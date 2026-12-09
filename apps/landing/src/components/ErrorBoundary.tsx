import { Component, useContext, useEffect, useState } from "react"
import type { ErrorInfo, ReactNode } from "react"
import { TRANSLATIONS } from "../data/translations.ts"
import type { Locale } from "../data/translations.ts"
import { LandingSiteContext } from "../lib/site-context.tsx"
import { BroadcastErrorView } from "./BroadcastErrorView.tsx"
import { MoonIcon, RefreshResetIcon, SunIcon } from "./Icons.tsx"
import type { ThemeMode } from "./Navbar.tsx"

const THEME_STORAGE_KEY = "dartclip-landing-theme"
const LOCALE_STORAGE_KEY = "dartclip-landing-locale"
const JSON_LD_SELECTOR = 'script[type="application/ld+json"][data-dartclip-seo="jsonld"]'

function readSafeTheme(): ThemeMode {
  if (typeof document === "undefined") return "dark"
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === "light" || saved === "dark") return saved
  } catch {
    // Storage unavailable in restricted browser contexts.
  }
  return document.documentElement.classList.contains("dark") ? "dark" : "light"
}

function readSafeLocale(): Locale {
  if (typeof document === "undefined") return "id"
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (saved === "id" || saved === "en") return saved
  } catch {
    // Storage unavailable in restricted browser contexts.
  }
  return document.documentElement.lang === "en" ? "en" : "id"
}

function syncErrorDocumentMeta(locale: Locale, title: string, description: string) {
  if (typeof document === "undefined") return
  try {
    document.documentElement.lang = locale
    document.title = title

    const upsert = (key: string, content: string) => {
      const existing = document.head.querySelector<HTMLMetaElement>(`meta[name="${key}"]`)
      const el = existing ?? document.createElement("meta")
      el.setAttribute("name", key)
      el.setAttribute("content", content)
      if (!existing) document.head.appendChild(el)
    }

    upsert("robots", "noindex, nofollow")
    upsert("description", description)

    for (const script of document.head.querySelectorAll(JSON_LD_SELECTOR)) {
      script.remove()
    }
  } catch {
    // Avoid throwing inside the fallback boundary.
  }
}

export interface ErrorFallbackViewProps {
  embedded?: boolean
}

export function ErrorFallbackView({ embedded = false }: ErrorFallbackViewProps) {
  const siteCtx = useContext(LandingSiteContext)
  const [theme, setTheme] = useState<ThemeMode>(readSafeTheme)
  const [localLocale, setLocalLocale] = useState<Locale>(readSafeLocale)

  const locale = embedded && siteCtx ? siteCtx.locale : localLocale
  const copy = TRANSLATIONS[locale]
  const errCopy = copy.errors.serverError
  const themeAriaLabel =
    theme === "dark" ? copy.nav.themeLightLabel : copy.nav.themeDarkLabel

  useEffect(() => {
    if (embedded) return
    try {
      document.documentElement.classList.toggle("dark", theme === "dark")
      window.localStorage.setItem(THEME_STORAGE_KEY, theme)
    } catch {
      // Ignore storage write errors.
    }
  }, [embedded, theme])

  useEffect(() => {
    if (!embedded) {
      try {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, locale)
      } catch {
        // Ignore storage write errors.
      }
    }
    syncErrorDocumentMeta(locale, errCopy.metaTitle, errCopy.metaDescription)
  }, [embedded, locale, errCopy.metaTitle, errCopy.metaDescription])

  const handleReload = () => {
    if (typeof window !== "undefined") {
      window.location.reload()
    }
  }

  const errorContent = (
    <BroadcastErrorView
      variant="500"
      role="alert"
      timecode="00:05:00"
      signalLabel={errCopy.signalLabel}
      statusText={errCopy.statusText}
      monitorFooter={errCopy.monitorFooter}
      headingBefore={errCopy.headingBefore}
      headingAccent={errCopy.headingAccent}
      body={errCopy.body}
      actions={
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <button
            type="button"
            onClick={handleReload}
            className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-5 py-2.5 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] active:scale-[0.99]"
          >
            <RefreshResetIcon size={15} />
            <span>{errCopy.reloadCta}</span>
          </button>
          <a
            href="/"
            className="inline-flex min-h-[46px] items-center justify-center rounded-[10px] border border-[var(--border-ui)] bg-[var(--surface)] px-5 py-2.5 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--surface-2)] active:scale-[0.99]"
          >
            {errCopy.homeCta}
          </a>
        </div>
      }
    />
  )

  if (embedded) {
    return <main id="main-content">{errorContent}</main>
  }

  return (
    <div className="flex min-h-screen flex-col bg-[var(--bg)] text-[var(--ink)]">
      <header className="border-b border-[var(--border)] bg-[var(--bg)]">
        <div className="mx-auto flex min-h-14 max-w-[1080px] items-center justify-between gap-3 px-4 py-1 sm:px-6 lg:px-8">
          <a
            href="/"
            aria-label={copy.nav.brandLabel}
            className="inline-flex min-h-[44px] items-center gap-2.5 rounded-[6px] text-[var(--ink)]"
          >
            <svg
              width="28"
              height="28"
              viewBox="0 0 64 64"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <defs>
                <mask
                  id="dartclip-err-mark-cut"
                  maskUnits="userSpaceOnUse"
                  x="-8"
                  y="-8"
                  width="80"
                  height="80"
                >
                  <rect x="-8" y="-8" width="80" height="80" fill="#ffffff" />
                  <path
                    d="M 5.5,17.5 L 38.5,32 L 5.5,46.5 Z"
                    fill="#000000"
                    stroke="#000000"
                    strokeWidth="6.4"
                    strokeLinejoin="round"
                  />
                </mask>
              </defs>
              <g
                fill="none"
                stroke="currentColor"
                strokeWidth="5"
                mask="url(#dartclip-err-mark-cut)"
              >
                <circle cx="33.75" cy="32" r="22.5" />
                <circle cx="33.75" cy="32" r="11.5" />
              </g>
              <path d="M 5.5,17.5 L 38.5,32 L 5.5,46.5 Z" fill="currentColor" />
            </svg>
            <span className="font-display text-lg font-semibold tracking-[-0.03em]">
              Dart<span className="text-[var(--ink-muted)]">Clip</span>
            </span>
          </a>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setLocalLocale((prev) => (prev === "id" ? "en" : "id"))}
              aria-label={copy.nav.langToggleLabel}
              title={copy.nav.langToggleLabel}
              data-tooltip={copy.nav.langToggleLabel}
              className="icon-tooltip icon-tooltip-below font-mono-spec inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-[8px] px-2.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] active:scale-[0.97] sm:min-h-[38px]"
            >
              <span className={locale === "id" ? "font-semibold text-[var(--accent)]" : ""}>
                ID
              </span>
              <span aria-hidden="true">/</span>
              <span className={locale === "en" ? "font-semibold text-[var(--accent)]" : ""}>
                EN
              </span>
            </button>

            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
              aria-label={themeAriaLabel}
              title={themeAriaLabel}
              data-tooltip={themeAriaLabel}
              className="icon-tooltip icon-tooltip-below icon-tooltip-end inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[8px] text-[var(--ink-subtle)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--ink)] active:scale-[0.97] sm:min-h-[38px] sm:min-w-[38px]"
            >
              {theme === "dark" ? <SunIcon size={17} /> : <MoonIcon size={17} />}
            </button>
          </div>
        </div>
      </header>

      <main id="main-content" className="flex flex-1 items-center">
        <div className="w-full">{errorContent}</div>
      </main>

      <footer className="border-t border-[var(--border)] bg-[var(--bg)] py-6">
        <div className="mx-auto max-w-[1080px] px-4 font-mono-spec text-xs text-[var(--ink-muted)] sm:px-6 lg:px-8">
          <p>© 2026 DartClip · dartclip.app</p>
        </div>
      </footer>
    </div>
  )
}

export function RouteErrorFallback() {
  return <ErrorFallbackView embedded />
}

interface ErrorBoundaryProps {
  children: ReactNode
}

interface ErrorBoundaryState {
  hasError: boolean
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true }
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[landing] Unhandled render error:", error.message, info.componentStack)
  }

  override render() {
    if (this.state.hasError) {
      return <ErrorFallbackView />
    }
    return this.props.children
  }
}
