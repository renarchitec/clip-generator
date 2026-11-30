import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react"

export const SIDEBAR_STORAGE_KEY = "dartclip:sidebar:minimized"
export const SIDEBAR_COOKIE_KEY = "clipper_sidebar"

interface SidebarContextValue {
  minimized: boolean
  setMinimized: (next: boolean, options?: { persist?: boolean }) => void
  toggle: () => void
}

const SidebarContext = createContext<SidebarContextValue | null>(null)

function persistSidebarPreference(minimized: boolean) {
  const value = minimized ? "1" : "0"
  try {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, value)
  } catch {
    // ignore storage errors
  }
  try {
    document.cookie = `${SIDEBAR_COOKIE_KEY}=${value}; Path=/; Max-Age=31536000; SameSite=Lax`
  } catch {
    // ignore cookie errors
  }
}

export function SidebarProvider({
  initialMinimized,
  children,
}: {
  initialMinimized: boolean | null
  children: ReactNode
}) {
  const [minimized, setMinimizedState] = useState<boolean>(initialMinimized ?? false)

  useEffect(() => {
    if (initialMinimized !== null) return
    try {
      const saved = window.localStorage.getItem(SIDEBAR_STORAGE_KEY)
      if (saved === "1") {
        setMinimizedState(true)
        persistSidebarPreference(true)
      } else if (saved === "0") {
        setMinimizedState(false)
        persistSidebarPreference(false)
      } else if (window.innerWidth < 1280) {
        setMinimizedState(true)
      }
    } catch {
      // ignore storage errors
    }
  }, [initialMinimized])

  const setMinimized = useCallback((next: boolean, options?: { persist?: boolean }) => {
    setMinimizedState(next)
    if (options?.persist !== false) {
      persistSidebarPreference(next)
    }
  }, [])

  const toggle = useCallback(() => {
    setMinimizedState((prev) => {
      const next = !prev
      persistSidebarPreference(next)
      return next
    })
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== "b") return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return
      }
      event.preventDefault()
      toggle()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [toggle])

  const value = useMemo(
    () => ({ minimized, setMinimized, toggle }),
    [minimized, setMinimized, toggle],
  )

  return <SidebarContext.Provider value={value}>{children}</SidebarContext.Provider>
}

export function useSidebarState(): SidebarContextValue {
  const context = useContext(SidebarContext)
  if (!context) {
    throw new Error("useSidebarState must be used within SidebarProvider")
  }
  return context
}
