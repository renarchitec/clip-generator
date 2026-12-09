import { useEffect, useRef, useState } from "react"
import { Link } from "@tanstack/react-router"
import { SITE_CONFIG } from "../data/site-config.ts"
import type { LandingCopy, Locale } from "../data/translations.ts"
import type { LandingFeatureFlags } from "../lib/feature-flags.ts"
import { useHomeSectionNav } from "../lib/site-context.tsx"
import { CloseIcon, ExternalLinkIcon, GlobeIcon, MenuIcon, MoonIcon, SunIcon } from "./Icons.tsx"

export type ThemeMode = "dark" | "light"

export interface NavbarProps {
  copy: LandingCopy
  locale: Locale
  theme: ThemeMode
  flags: LandingFeatureFlags
  onToggleLocale: () => void
  onToggleTheme: () => void
}

const SECTION_NAV_ITEMS: readonly {
  key: Exclude<keyof LandingCopy["nav"]["links"], "blog" | "changelog">
  sectionId: string
}[] = [
  { key: "studio", sectionId: "studio" },
  { key: "demo", sectionId: "demo" },
  { key: "comparison", sectionId: "comparison" },
  { key: "download", sectionId: "download" },
  { key: "faq", sectionId: "faq" },
]

export function Navbar({
  copy,
  locale,
  theme,
  flags,
  onToggleLocale,
  onToggleTheme,
}: NavbarProps) {
  const [mobileOpen, setMobileOpen] = useState(false)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const { isBlogActive, isChangelogActive, navigateToSection } = useHomeSectionNav()

  useEffect(() => {
    if (!mobileOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileOpen(false)
        menuButtonRef.current?.focus()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [mobileOpen])

  const skipLabel = locale === "id" ? "Lewati ke konten utama" : "Skip to main content"
  const themeAriaLabel =
    theme === "dark" ? copy.nav.themeLightLabel : copy.nav.themeDarkLabel

  return (
    <>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-50 focus:rounded-[6px] focus:bg-[var(--accent-solid)] focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-[var(--accent-ink)]"
      >
        {skipLabel}
      </a>

      <header className="sticky top-0 z-40 border-b border-[var(--border)] bg-[var(--bg)]/88 backdrop-blur-md">
        <div className="mx-auto flex min-h-14 max-w-[1200px] items-center justify-between gap-3 px-4 py-1 sm:px-6 lg:px-8">
          <a
            href="/"
            onClick={(event) => navigateToSection(event, "top", () => setMobileOpen(false))}
            className="inline-flex min-h-[44px] shrink-0 items-center rounded-[6px]"
            aria-label={copy.nav.brandLabel}
          >
            <img
              src={theme === "dark" ? "/logo-horizontal-dark.svg" : "/logo-horizontal.svg"}
              alt="DartClip"
              width={124}
              height={34}
              className="h-[30px] w-auto sm:h-[34px]"
            />
          </a>

          <nav aria-label="Primary" className="hidden items-center gap-0.5 lg:flex xl:gap-1">
            {SECTION_NAV_ITEMS.map((item) => (
              <a
                key={item.key}
                href={`/#${item.sectionId}`}
                onClick={(event) => navigateToSection(event, item.sectionId)}
                className="whitespace-nowrap rounded-[8px] px-2.5 py-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] xl:px-3"
              >
                {copy.nav.links[item.key]}
              </a>
            ))}

            <Link
              to="/blog"
              aria-current={isBlogActive ? "page" : undefined}
              className={
                isBlogActive
                  ? "relative whitespace-nowrap rounded-[8px] bg-[var(--surface-2)] px-2.5 py-2 text-sm font-semibold text-[var(--ink)] transition-colors after:pointer-events-none after:absolute after:inset-x-2.5 after:bottom-1 after:h-[1.5px] after:rounded-full after:bg-[var(--accent)] xl:px-3 xl:after:inset-x-3"
                  : "whitespace-nowrap rounded-[8px] px-2.5 py-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] xl:px-3"
              }
            >
              {copy.nav.links.blog}
            </Link>

            <Link
              to="/changelog"
              aria-current={isChangelogActive ? "page" : undefined}
              className={
                isChangelogActive
                  ? "relative whitespace-nowrap rounded-[8px] bg-[var(--surface-2)] px-2.5 py-2 text-sm font-semibold text-[var(--ink)] transition-colors after:pointer-events-none after:absolute after:inset-x-2.5 after:bottom-1 after:h-[1.5px] after:rounded-full after:bg-[var(--accent)] xl:px-3 xl:after:inset-x-3"
                  : "whitespace-nowrap rounded-[8px] px-2.5 py-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] xl:px-3"
              }
            >
              {copy.nav.links.changelog}
            </Link>
          </nav>

          <div className="hidden items-center gap-1.5 lg:flex">
            <button
              type="button"
              onClick={onToggleLocale}
              aria-label={copy.nav.langToggleLabel}
              title={copy.nav.langToggleLabel}
              data-tooltip={copy.nav.langToggleLabel}
              className="icon-tooltip icon-tooltip-below font-mono-spec inline-flex min-h-[36px] items-center gap-1 rounded-[8px] px-2.5 py-1.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] active:scale-[0.97]"
            >
              <span
                className={
                  locale === "id" ? "font-semibold text-[var(--accent)]" : ""
                }
              >
                ID
              </span>
              <span aria-hidden="true">/</span>
              <span
                className={
                  locale === "en" ? "font-semibold text-[var(--accent)]" : ""
                }
              >
                EN
              </span>
            </button>

            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={themeAriaLabel}
              title={themeAriaLabel}
              data-tooltip={themeAriaLabel}
              className="icon-tooltip icon-tooltip-below icon-tooltip-end inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-[8px] text-[var(--ink-subtle)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] active:scale-[0.97]"
            >
              {theme === "dark" ? <SunIcon size={17} /> : <MoonIcon size={17} />}
            </button>

            {flags.appDownloads ? (
              <a
                href="/#download"
                onClick={(event) => navigateToSection(event, "download")}
                className="ml-1 inline-flex min-h-[36px] items-center justify-center rounded-[10px] bg-[var(--accent-solid)] px-4 py-1.5 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
              >
                {copy.nav.downloadCta}
              </a>
            ) : (
              <a
                href={SITE_CONFIG.webDemoNavUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-umami-event="cta_web_demo_nav"
                className="ml-1 inline-flex min-h-[36px] items-center justify-center gap-1.5 rounded-[10px] bg-[var(--accent-solid)] px-4 py-1.5 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
              >
                <GlobeIcon size={14} />
                <span>{copy.nav.webDemoCta}</span>
                <ExternalLinkIcon size={12} />
              </a>
            )}
          </div>

          <div className="flex items-center gap-2 lg:hidden">
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={themeAriaLabel}
              title={themeAriaLabel}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[8px] bg-[var(--surface-2)] text-[var(--ink)] transition-colors hover:bg-[var(--surface)] active:scale-[0.97]"
            >
              {theme === "dark" ? <SunIcon size={18} /> : <MoonIcon size={18} />}
            </button>

            <button
              ref={menuButtonRef}
              type="button"
              onClick={() => setMobileOpen((prev) => !prev)}
              aria-expanded={mobileOpen}
              aria-controls="mobile-nav-drawer"
              aria-label={mobileOpen ? copy.nav.closeMenuLabel : copy.nav.menuLabel}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-[8px] bg-[var(--surface-2)] px-3.5 text-sm font-medium text-[var(--ink)] transition-colors hover:bg-[var(--surface)] active:scale-[0.98]"
            >
              {mobileOpen ? <CloseIcon size={17} /> : <MenuIcon size={17} />}
              <span>{copy.nav.menuLabel}</span>
            </button>
          </div>
        </div>

        {mobileOpen && (
          <div
            id="mobile-nav-drawer"
            className="border-t border-[var(--border)] bg-[var(--surface)] px-4 pb-5 pt-3 shadow-[var(--card-shadow)] lg:hidden"
          >
            <nav aria-label="Mobile" className="flex flex-col gap-1">
              {SECTION_NAV_ITEMS.map((item) => (
                <a
                  key={item.key}
                  href={`/#${item.sectionId}`}
                  onClick={(event) =>
                    navigateToSection(event, item.sectionId, () => setMobileOpen(false))
                  }
                  className="flex min-h-[44px] items-center rounded-[8px] px-3 text-base font-medium text-[var(--ink)] transition-colors hover:bg-[var(--surface-2)]"
                >
                  {copy.nav.links[item.key]}
                </a>
              ))}

              <Link
                to="/blog"
                aria-current={isBlogActive ? "page" : undefined}
                onClick={() => setMobileOpen(false)}
                className={
                  isBlogActive
                    ? "flex min-h-[44px] items-center rounded-[8px] border-l-2 border-[var(--accent)] bg-[var(--surface-2)] px-3 text-base font-semibold text-[var(--ink)] transition-colors"
                    : "flex min-h-[44px] items-center rounded-[8px] px-3 text-base font-medium text-[var(--ink)] transition-colors hover:bg-[var(--surface-2)]"
                }
              >
                {copy.nav.links.blog}
              </Link>

              <Link
                to="/changelog"
                aria-current={isChangelogActive ? "page" : undefined}
                onClick={() => setMobileOpen(false)}
                className={
                  isChangelogActive
                    ? "flex min-h-[44px] items-center rounded-[8px] border-l-2 border-[var(--accent)] bg-[var(--surface-2)] px-3 text-base font-semibold text-[var(--ink)] transition-colors"
                    : "flex min-h-[44px] items-center rounded-[8px] px-3 text-base font-medium text-[var(--ink)] transition-colors hover:bg-[var(--surface-2)]"
                }
              >
                {copy.nav.links.changelog}
              </Link>
            </nav>

            <div className="mt-4 flex flex-col gap-2.5 border-t border-[var(--border)] pt-3">
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={onToggleLocale}
                  aria-label={copy.nav.langToggleLabel}
                  title={copy.nav.langToggleLabel}
                  className="font-mono-spec flex min-h-[44px] items-center justify-center gap-1.5 rounded-[8px] bg-[var(--surface-2)] px-3 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--bg)] active:scale-[0.98]"
                >
                  <span className={locale === "id" ? "font-semibold text-[var(--accent)]" : "text-[var(--ink-muted)]"}>
                    ID
                  </span>
                  <span aria-hidden="true">/</span>
                  <span className={locale === "en" ? "font-semibold text-[var(--accent)]" : "text-[var(--ink-muted)]"}>
                    EN
                  </span>
                </button>

                <button
                  type="button"
                  onClick={onToggleTheme}
                  aria-label={themeAriaLabel}
                  title={themeAriaLabel}
                  className="flex min-h-[44px] items-center justify-center rounded-[8px] bg-[var(--surface-2)] px-3 text-[var(--ink)] transition-colors hover:bg-[var(--bg)] active:scale-[0.98]"
                >
                  {theme === "dark" ? <SunIcon size={17} /> : <MoonIcon size={17} />}
                </button>
              </div>

              {flags.appDownloads ? (
                <a
                  href="/#download"
                  onClick={(event) =>
                    navigateToSection(event, "download", () => setMobileOpen(false))
                  }
                  className="flex min-h-[46px] w-full items-center justify-center rounded-[10px] bg-[var(--accent-solid)] px-4 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                >
                  {copy.nav.downloadCta}
                </a>
              ) : (
                <a
                  href={SITE_CONFIG.webDemoNavUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-umami-event="cta_web_demo_nav"
                  onClick={() => setMobileOpen(false)}
                  className="flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-4 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                >
                  <GlobeIcon size={15} />
                  <span>{copy.nav.webDemoCta}</span>
                  <ExternalLinkIcon size={13} />
                </a>
              )}
            </div>
          </div>
        )}
      </header>
    </>
  )
}
