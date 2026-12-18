import { useEffect, useRef, useState } from "react"
import { Link } from "@tanstack/react-router"
import { SITE_CONFIG } from "../data/site-config.ts"
import type { LandingCopy, Locale } from "../data/translations.ts"
import type { LandingFeatureFlags } from "../lib/feature-flags.ts"
import { useHomeSectionNav } from "../lib/site-context.tsx"
import { CloseIcon, ExternalLinkIcon, GithubIcon, GlobeIcon, MenuIcon, MoonIcon, StarIcon, SunIcon } from "./Icons.tsx"

export type ThemeMode = "dark" | "light"

export interface NavbarProps {
  copy: LandingCopy
  locale: Locale
  theme: ThemeMode
  flags: LandingFeatureFlags
  onToggleLocale: () => void
  onToggleTheme: () => void
}

const SECTIONS = ["studio", "demo", "comparison", "faq"] as const

const linkClass = "flex min-h-11 items-center rounded-[8px] px-3 text-base font-medium text-[var(--ink)] transition-colors hover:bg-[var(--surface-2)] active:bg-[var(--accent-soft)] lg:min-h-0 lg:whitespace-nowrap lg:px-2.5 lg:py-2 lg:text-sm lg:text-[var(--ink-muted)] lg:hover:text-[var(--ink)] xl:px-3"
const iconClass = "icon-tooltip icon-tooltip-below inline-flex size-11 items-center justify-center rounded-[8px] text-[var(--ink-subtle)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] active:bg-[var(--accent-soft)]"
const utilityClass = `${iconClass} icon-tooltip-end`
const ctaClass = "inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] bg-[var(--accent-solid)] px-2 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] active:bg-[var(--accent-hover)] min-[390px]:px-3 lg:ml-1 lg:min-h-9 lg:px-4 lg:py-1.5"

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
  const pages = [
    { key: "blog", to: "/blog", active: isBlogActive },
    { key: "changelog", to: "/changelog", active: isChangelogActive },
  ] as const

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
  const menuLabel = mobileOpen ? copy.nav.closeMenuLabel : copy.nav.menuLabel
  const closeMenu = () => setMobileOpen(false)

  const links = (
    <>
      {SECTIONS.map((section) => (
        <a
          key={section}
          href={`/#${section}`}
          onClick={(event) => navigateToSection(event, section, closeMenu)}
          className={linkClass}
        >
          {copy.nav.links[section]}
        </a>
      ))}
      {pages.map(({ key, to, active }) => (
        <Link
          key={key}
          to={to}
          aria-current={active ? "page" : undefined}
          onClick={closeMenu}
          className={active
            ? "relative flex min-h-11 items-center rounded-[8px] bg-[var(--surface-2)] px-3 text-base font-semibold text-[var(--ink)] transition-colors max-lg:border-l-2 max-lg:border-[var(--accent)] lg:min-h-0 lg:whitespace-nowrap lg:px-2.5 lg:py-2 lg:text-sm lg:after:pointer-events-none lg:after:absolute lg:after:inset-x-2.5 lg:after:bottom-1 lg:after:h-[1.5px] lg:after:rounded-full lg:after:bg-[var(--accent)] xl:px-3 xl:after:inset-x-3"
            : linkClass}
        >
          {copy.nav.links[key]}
        </Link>
      ))}
    </>
  )

  const utilities = (
    <>
      <button
        type="button"
        onClick={onToggleLocale}
        aria-label={copy.nav.langToggleLabel}
        title={copy.nav.langToggleLabel}
        data-tooltip={copy.nav.langToggleLabel}
        className={utilityClass}
      >
        <GlobeIcon size={18} />
      </button>
      <button
        type="button"
        onClick={onToggleTheme}
        aria-label={themeAriaLabel}
        title={themeAriaLabel}
        data-tooltip={themeAriaLabel}
        className={utilityClass}
      >
        {theme === "dark" ? <SunIcon size={17} /> : <MoonIcon size={17} />}
      </button>
    </>
  )

  const primaryAction = flags.appDownloads ? (
    <a
      href="/#download"
      onClick={(event) => navigateToSection(event, "download", closeMenu)}
      className={ctaClass}
    >
      {copy.nav.downloadCta}
    </a>
  ) : (
    <a
      href={SITE_CONFIG.webDemoNavUrl}
      target="_blank"
      rel="noopener noreferrer"
      data-umami-event="cta_web_demo_nav"
      onClick={closeMenu}
      className={ctaClass}
    >
      <GlobeIcon className="hidden sm:block" size={14} />
      <span>{copy.nav.webDemoCta}</span>
      <ExternalLinkIcon className="hidden sm:block" size={12} />
    </a>
  )

  return (
    <>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-50 focus:rounded-[6px] focus:bg-[var(--accent-solid)] focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-[var(--accent-ink)]"
      >
        {skipLabel}
      </a>

      <header className="sticky top-0 z-40 border-b border-[var(--border)] bg-[var(--bg)]/88 backdrop-blur-md">
        <div className="mx-auto flex min-h-14 max-w-[1200px] items-center justify-between gap-2 px-4 py-1 sm:px-6 lg:px-8">
          <a
            href="/"
            onClick={(event) => navigateToSection(event, "top", closeMenu)}
            className="inline-flex min-h-11 min-w-11 shrink-0 items-center rounded-[6px]"
            aria-label={copy.nav.brandLabel}
          >
            <picture>
              {flags.selfHosted && <source media="(width < 360px)" srcSet="/logo.svg" width={24} height={24} />}
              <img
                src={theme === "dark" ? "/logo-horizontal-dark.svg" : "/logo-horizontal.svg"}
                alt="DartClip"
                width={124}
                height={34}
                className={`h-6 w-auto transition-none min-[390px]:h-[30px] sm:h-[34px] ${flags.selfHosted ? "max-[360px]:dark:invert" : ""}`}
              />
            </picture>
          </a>

          <nav aria-label="Primary" className="hidden items-center gap-1 lg:flex">
            {links}
          </nav>

          <div className="flex items-center gap-2 lg:gap-1.5">
            {flags.selfHosted && (
              <a
                href={SITE_CONFIG.repoUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={copy.nav.githubStarLabel}
                data-tooltip={copy.nav.githubStarLabel}
                data-umami-event="cta_github_star_nav"
                className={`${iconClass} icon-tooltip-start shrink-0 gap-1`}
              >
                <GithubIcon size={20} />
                <StarIcon size={16} />
              </a>
            )}
            <div className="hidden lg:contents">{utilities}</div>
            {primaryAction}

            <button
              ref={menuButtonRef}
              type="button"
              onClick={() => setMobileOpen((prev) => !prev)}
              aria-expanded={mobileOpen}
              aria-controls="mobile-nav-drawer"
              aria-label={menuLabel}
              title={menuLabel}
              data-tooltip={menuLabel}
              className="icon-tooltip icon-tooltip-below icon-tooltip-end inline-flex size-11 shrink-0 items-center justify-center rounded-[8px] bg-[var(--surface-2)] text-[var(--ink)] hover:bg-[var(--surface)] active:bg-[var(--accent-soft)] lg:hidden"
            >
              {mobileOpen ? <CloseIcon size={17} /> : <MenuIcon size={17} />}
            </button>
          </div>
        </div>

        {mobileOpen && (
          <div
            id="mobile-nav-drawer"
            className="border-t border-[var(--border)] bg-[var(--surface)] px-4 pb-5 pt-3 shadow-[var(--card-shadow)] lg:hidden"
          >
            <nav aria-label="Mobile" className="flex flex-col gap-1">
              {links}
            </nav>

            <div className="mt-2 flex justify-end gap-2 border-t border-[var(--border)] pt-2">
              {utilities}
            </div>
          </div>
        )}
      </header>
    </>
  )
}
