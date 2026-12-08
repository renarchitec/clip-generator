import { createContext, useCallback, useContext } from "react"
import type { MouseEvent } from "react"
import { useLocation, useNavigate } from "@tanstack/react-router"
import type { DownloadPlatform } from "../data/site-config.ts"
import type { LandingCopy, Locale } from "../data/translations.ts"
import type { LandingFeatureFlags } from "./feature-flags.ts"
import type { ThemeMode } from "../components/Navbar.tsx"

export interface LandingSiteContextValue {
  locale: Locale
  theme: ThemeMode
  copy: LandingCopy
  flags: LandingFeatureFlags
  toggleLocale: () => void
  toggleTheme: () => void
  openDownload: (platform: DownloadPlatform) => void
  openDonate: () => void
}

export const LandingSiteContext = createContext<LandingSiteContextValue | null>(null)

export function useLandingSite(): LandingSiteContextValue {
  const ctx = useContext(LandingSiteContext)
  if (!ctx) {
    throw new Error("useLandingSite must be used inside LandingSiteContext")
  }
  return ctx
}

export function scrollToSectionId(sectionId: string): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false
  const reduced =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  const behavior: ScrollBehavior = reduced ? "auto" : "smooth"

  if (sectionId === "top") {
    window.scrollTo({ top: 0, behavior })
    return true
  }

  const target = document.getElementById(sectionId)
  if (!target) return false
  target.scrollIntoView({ behavior, block: "start" })
  return true
}

function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return (
    event.button === 0 &&
    !event.defaultPrevented &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  )
}

export function useHomeSectionNav() {
  const location = useLocation()
  const navigate = useNavigate()

  const navigateToSection = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, sectionId: string, onAfter?: () => void) => {
      onAfter?.()
      if (!isPlainLeftClick(event)) return

      event.preventDefault()
      if (location.pathname === "/") {
        const nextUrl = sectionId === "top" ? "/" : `/#${sectionId}`
        window.history.replaceState(window.history.state, "", nextUrl)
        scrollToSectionId(sectionId)
        return
      }

      void navigate({
        to: "/",
        hash: sectionId === "top" ? undefined : sectionId,
      })
    },
    [location.pathname, navigate],
  )

  return {
    pathname: location.pathname,
    isBlogActive: location.pathname === "/blog" || location.pathname.startsWith("/blog/"),
    navigateToSection,
  }
}
