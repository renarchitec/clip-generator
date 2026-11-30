import { useEffect, useId, useMemo, useState } from "react"
import { Link, useNavigate, useRouterState } from "@tanstack/react-router"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowUpRight, Film, Globe, Library, ListVideo, LogOut, MessageSquare, PanelLeftClose, PanelLeftOpen, Settings, Shield } from "lucide-react"
import { api, trackUserEvent, type MeResponse, type User } from "@/lib/api"
import { DESKTOP_DOWNLOAD_URL, WorkspaceUserContext } from "@/lib/demo-context"
import { useLanguage, useT } from "@/lib/i18n"
import { ThemeSelect } from "@/lib/theme"
import { FeedbackDialog } from "@/components/feedback"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

const SIDEBAR_STORAGE_KEY = "dartclip:sidebar:minimized"

// "/" must match exactly; "/jobs" stays active on /jobs/<id>.
const navItems = [
  { to: "/", exact: true, icon: Film, key: "dashboard" },
  { to: "/jobs", exact: false, icon: ListVideo, key: "jobs" },
  { to: "/clips", exact: false, icon: Library, key: "clips" },
] as const

export function BrandMark({ className }: { className?: string }) {
  const maskId = useId()
  return <svg viewBox="0 0 64 64" fill="none" aria-hidden="true" className={className}>
    <defs>
      <mask id={maskId} maskUnits="userSpaceOnUse" x="-8" y="-8" width="80" height="80">
        <rect x="-8" y="-8" width="80" height="80" fill="#fff" />
        <path d="M 5.5,17.5 L 38.5,32 L 5.5,46.5 Z" fill="#000" stroke="#000" strokeWidth="6.4" strokeLinejoin="round" />
      </mask>
    </defs>
    <g mask={`url(#${maskId})`}>
      <circle cx="33.75" cy="32" r="22.5" stroke="currentColor" strokeWidth="5" />
      <circle cx="33.75" cy="32" r="11.5" stroke="currentColor" strokeWidth="5" />
    </g>
    <path d="M 5.5,17.5 L 38.5,32 L 5.5,46.5 Z" fill="currentColor" />
  </svg>
}

export function Brand({ compact = false }: { compact?: boolean }) {
  return <Link to="/" className="group inline-flex min-h-11 items-center gap-2 font-display md:min-h-10 text-lg font-semibold tracking-[-0.06em]" aria-label="DartClip home"><span className="grid size-8 place-items-center rounded-md bg-primary text-primary-foreground"><BrandMark className="size-5" /></span>{!compact && <span>DartClip</span>}</Link>
}

export function Preferences() {
  const t = useT()
  const { language, setLanguage } = useLanguage()
  return <div className="flex items-center gap-1"><DropdownMenu><DropdownMenuTrigger aria-label={t.language} title={t.language} className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md px-2 md:min-h-10 md:px-2.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><Globe className="size-[18px]" aria-hidden="true"/><span aria-hidden="true" className="font-mono text-xs font-semibold leading-none tracking-wide">{language.toUpperCase()}</span><span className="sr-only">{t.language}: {language.toUpperCase()}</span></DropdownMenuTrigger><DropdownMenuContent align="end" className="min-w-40"><DropdownMenuLabel>{t.language}</DropdownMenuLabel><DropdownMenuSeparator/><DropdownMenuItem onSelect={() => setLanguage("en")}><span className="w-6 font-mono text-[10px]">EN</span>English{language === "en" && <span className="ml-auto">✓</span>}</DropdownMenuItem><DropdownMenuItem onSelect={() => setLanguage("id")}><span className="w-6 font-mono text-[10px]">ID</span>Bahasa Indonesia{language === "id" && <span className="ml-auto">✓</span>}</DropdownMenuItem></DropdownMenuContent></DropdownMenu><ThemeSelect /></div>
}

function AccountMenu({ user }: { user: User }) {
  const t = useT()
  const navigate = useNavigate()
  const client = useQueryClient()
  const name = user.name || user.email
  const initials = name.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join("") || "U"
  const signOut = async () => { await api("/auth/logout", { method: "POST" }).catch(() => {}); client.clear(); await navigate({ to: "/login" }) }
  return <DropdownMenu><DropdownMenuTrigger aria-label={`${t.accountMenu}: ${name}`} title={name} className="inline-flex size-11 items-center justify-center rounded-full md:size-10 transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{user.avatarUrl ? <img src={user.avatarUrl} alt="" referrerPolicy="no-referrer" className="size-8 rounded-full object-cover ring-1 ring-border"/> : <span className="grid size-8 place-items-center rounded-full bg-accent/10 font-display text-xs font-semibold tracking-wide text-accent">{initials}</span>}<span className="sr-only">{t.accountMenu}</span></DropdownMenuTrigger><DropdownMenuContent align="end" className="w-[min(16rem,calc(100vw-1.5rem))]"><DropdownMenuLabel className="px-2 py-2"><span className="flex items-center gap-3">{user.avatarUrl ? <img src={user.avatarUrl} alt="" referrerPolicy="no-referrer" className="size-9 shrink-0 rounded-lg object-cover ring-1 ring-border"/> : <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent/10 font-display text-sm font-semibold text-accent">{initials}</span>}<span className="min-w-0"><span className="block truncate text-sm font-medium text-foreground">{user.name || t.account}</span><span className="mt-0.5 block truncate text-xs font-normal text-muted-foreground">{user.email}</span></span></span></DropdownMenuLabel><DropdownMenuSeparator/>{user.role === "admin" && <DropdownMenuItem asChild className="min-h-10"><Link to="/admin"><Shield className="size-4"/>{t.admin}</Link></DropdownMenuItem>}<DropdownMenuItem asChild className="min-h-10"><Link to="/settings"><Settings className="size-4"/>{t.settings}</Link></DropdownMenuItem><DropdownMenuItem onSelect={() => void signOut()} className="min-h-10 text-destructive focus:bg-destructive/10 focus:text-destructive"><LogOut className="size-4"/>{t.signOut}</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
}

export function Topbar({
  user,
  onOpenFeedback,
  sidebarMinimized,
  onToggleSidebar,
}: {
  user?: User
  onOpenFeedback?: () => void
  sidebarMinimized?: boolean
  onToggleSidebar?: () => void
}) {
  const t = useT()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const isAdmin = user?.role === "admin"
  const pageTitle = pathname === "/jobs/" || pathname === "/jobs" ? t.jobs : pathname.startsWith("/jobs/") ? t.jobDetails : pathname === "/clips" ? t.clips : pathname === "/settings" ? t.settings : pathname === "/admin" ? t.admin : t.dashboard
  return <header className="sticky top-0 z-20 border-b border-border/80 bg-background/90 pt-[env(safe-area-inset-top)] backdrop-blur-md">
    <div className="px-4 sm:px-5">
      <div className="flex min-h-13 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="md:hidden"><Brand/></span>
          {onToggleSidebar && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="topbar-sidebar-toggle"
                  onClick={onToggleSidebar}
                  aria-label={sidebarMinimized ? t.expandSidebar : t.minimizeSidebar}
                  aria-expanded={!sidebarMinimized}
                  className="hidden shrink-0 text-muted-foreground hover:text-foreground md:inline-flex"
                >
                  {sidebarMinimized ? <PanelLeftOpen className="size-4" aria-hidden="true" /> : <PanelLeftClose className="size-4" aria-hidden="true" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="flex items-center gap-2">
                <span>{sidebarMinimized ? t.expandSidebar : t.minimizeSidebar}</span>
                <kbd className="rounded bg-background/20 px-1 font-mono text-[10px]">⌘B</kbd>
              </TooltipContent>
            </Tooltip>
          )}
          <h1 className="hidden truncate font-display text-sm font-medium tracking-[-.01em] text-muted-foreground md:block">{pageTitle}</h1>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          {user && onOpenFeedback && (
            <button
              type="button"
              onClick={onOpenFeedback}
              aria-label={t.feedbackNav}
              title={t.feedbackNav}
              className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md px-2 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-10 md:px-2.5"
            >
              <MessageSquare className="size-[18px] shrink-0" aria-hidden="true" />
              <span className="hidden text-xs font-medium sm:inline">{t.feedback}</span>
            </button>
          )}
          <Preferences />
          {user && <AccountMenu user={user}/>}
        </div>
      </div>
      <nav aria-label={t.mainNavigation} className={`grid gap-1 pb-2 md:hidden ${isAdmin ? "grid-cols-4" : "grid-cols-3"}`}>
        {navItems.map(({ to, exact, icon: Icon, key }) => <Link key={to} to={to} activeOptions={{ exact }} className="group relative flex min-h-10 min-w-0 items-center justify-center gap-1 rounded-md px-1 text-center text-xs leading-tight transition-colors sm:gap-2 sm:px-3" inactiveProps={{ className: "text-muted-foreground hover:bg-secondary hover:text-foreground" }} activeProps={{ className: "bg-accent/10 font-medium text-foreground before:absolute before:inset-x-3 before:bottom-0 before:h-0.5 before:rounded-full before:bg-accent dark:bg-accent/15" }}><Icon className="size-4 shrink-0 group-data-[status=active]:text-accent" aria-hidden="true"/><span className="min-w-0">{t[key]}</span></Link>)}
        {isAdmin && <Link to="/admin" activeOptions={{ exact: false }} className="group relative flex min-h-10 min-w-0 items-center justify-center gap-1 rounded-md px-1 text-center text-xs leading-tight transition-colors sm:gap-2 sm:px-3" inactiveProps={{ className: "text-muted-foreground hover:bg-secondary hover:text-foreground" }} activeProps={{ className: "bg-accent/10 font-medium text-foreground before:absolute before:inset-x-3 before:bottom-0 before:h-0.5 before:rounded-full before:bg-accent dark:bg-accent/15" }}><Shield className="size-4 shrink-0 group-data-[status=active]:text-accent" aria-hidden="true"/><span className="min-w-0">{t.admin}</span></Link>}
      </nav>
    </div>
  </header>
}

export function WorkspaceShell({ children, user }: { children: React.ReactNode; user: User }) {
  const t = useT()
  const client = useQueryClient()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const editorWorkspace = pathname === "/"
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [sidebarMinimized, setSidebarMinimized] = useState(false)

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SIDEBAR_STORAGE_KEY)
      if (saved === "1") {
        setSidebarMinimized(true)
      } else if (saved === "0") {
        setSidebarMinimized(false)
      } else if (window.innerWidth < 1280) {
        setSidebarMinimized(true)
      }
    } catch {
      // ignore storage errors
    }
  }, [])

  const setSidebarState = (next: boolean) => {
    setSidebarMinimized(next)
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0")
    } catch {
      // ignore storage errors
    }
  }

  const toggleSidebar = () => {
    setSidebarMinimized((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0")
      } catch {
        // ignore storage errors
      }
      return next
    })
  }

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
      toggleSidebar()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  const meQuery = useQuery({
    queryKey: ["auth", "me"],
    queryFn: () => api<MeResponse>("/auth/me"),
    staleTime: 30_000,
  })
  const resolvedUser = meQuery.data?.user ?? user
  const isDemo = resolvedUser.role === "demo"
  const isAdmin = resolvedUser.role === "admin"
  const quota = meQuery.data?.demoQuota ?? null

  const contextValue = useMemo(() => ({
    user: resolvedUser,
    isDemo,
    isAdmin,
    quota,
    refreshQuota: () => { void client.invalidateQueries({ queryKey: ["auth", "me"] }) },
  }), [resolvedUser, isDemo, isAdmin, quota, client])

  const renderDesktopNavItem = (
    to: "/" | "/jobs" | "/clips" | "/admin",
    exact: boolean,
    Icon: typeof Film,
    label: string,
  ) => {
    const link = (
      <Link
        key={to}
        to={to}
        activeOptions={{ exact }}
        aria-label={sidebarMinimized ? label : undefined}
        className={`group relative flex items-center text-sm transition-colors ${
          sidebarMinimized
            ? "mx-auto size-10 justify-center rounded-xl"
            : "min-h-10 gap-3 rounded-lg px-3"
        }`}
        inactiveProps={{ className: "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground" }}
        activeProps={{
          className: sidebarMinimized
            ? "bg-accent/12 font-medium text-foreground shadow-2xs ring-1 ring-accent/25 dark:bg-accent/20"
            : "bg-accent/10 font-medium text-foreground before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-full before:bg-accent dark:bg-accent/15",
        }}
      >
        <Icon className="size-4 shrink-0 group-data-[status=active]:text-accent" aria-hidden="true" />
        {!sidebarMinimized && <span className="truncate">{label}</span>}
      </Link>
    )

    if (!sidebarMinimized) return link
    return (
      <Tooltip key={to}>
        <TooltipTrigger asChild>{link}</TooltipTrigger>
        <TooltipContent side="right">{label}</TooltipContent>
      </Tooltip>
    )
  }

  return <WorkspaceUserContext.Provider value={contextValue}>
    <div className="min-h-screen bg-background">
      {!sidebarMinimized && (
        <div
          aria-hidden="true"
          onClick={() => setSidebarState(true)}
          className="fixed inset-0 z-20 hidden bg-black/20 backdrop-blur-[1px] md:block xl:hidden"
        />
      )}
      <aside
        data-testid="floating-sidebar"
        data-state={sidebarMinimized ? "minimized" : "expanded"}
        className={`fixed inset-y-3 left-3 z-30 hidden flex-col overflow-hidden rounded-2xl border border-sidebar-border bg-sidebar/95 shadow-lg shadow-black/[0.07] backdrop-blur-md transition-[width,padding] duration-200 ease-out dark:shadow-black/45 md:flex ${
          sidebarMinimized ? "w-[56px] px-1.5 py-3" : "w-[204px] px-3 py-3.5"
        }`}
      >
        <div className={`flex items-center ${sidebarMinimized ? "justify-center" : "justify-between gap-1"}`}>
          {sidebarMinimized ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <div className="flex items-center justify-center">
                  <Brand compact />
                </div>
              </TooltipTrigger>
              <TooltipContent side="right">DartClip</TooltipContent>
            </Tooltip>
          ) : (
            <>
              <Brand />
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="sidebar-collapse-button"
                    onClick={toggleSidebar}
                    aria-label={t.minimizeSidebar}
                    className="size-8 shrink-0 rounded-lg text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                  >
                    <PanelLeftClose className="size-4" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">{t.minimizeSidebar}</TooltipContent>
              </Tooltip>
            </>
          )}
        </div>
        <nav aria-label={t.mainNavigation} className={`mt-5 flex-1 overflow-y-auto ${sidebarMinimized ? "space-y-1.5" : "space-y-1"}`}>
          {navItems.map(({ to, exact, icon, key }) => renderDesktopNavItem(to, exact, icon, t[key]))}
          {isAdmin && renderDesktopNavItem("/admin", false, Shield, t.admin)}
        </nav>
        <div className={`mt-auto border-t border-sidebar-border pt-2.5 ${sidebarMinimized ? "flex flex-col items-center gap-1.5" : "space-y-1"}`}>
          {sidebarMinimized ? (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => setFeedbackOpen(true)}
                    aria-label={t.feedback}
                    className="size-10 rounded-xl text-sidebar-foreground/75 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                  >
                    <MessageSquare className="size-4" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">{t.feedback}</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    data-testid="sidebar-expand-button"
                    onClick={toggleSidebar}
                    aria-label={t.expandSidebar}
                    className="size-10 rounded-xl text-sidebar-foreground/75 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                  >
                    <PanelLeftOpen className="size-4" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">{t.expandSidebar}</TooltipContent>
              </Tooltip>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setFeedbackOpen(true)}
              className="flex min-h-10 w-full items-center gap-3 rounded-lg px-3 text-left text-sm text-sidebar-foreground/75 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <MessageSquare className="size-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{t.feedback}</span>
            </button>
          )}
        </div>
      </aside>
      <div
        className={`flex min-h-screen min-w-0 flex-col transition-[padding] duration-200 ease-out ${
          sidebarMinimized ? "md:pl-[76px]" : "md:pl-[76px] xl:pl-[224px]"
        }`}
      >
        <Topbar
          user={resolvedUser}
          onOpenFeedback={() => setFeedbackOpen(true)}
          sidebarMinimized={sidebarMinimized}
          onToggleSidebar={toggleSidebar}
        />
        {isDemo && (
          <div role="status" className="border-b border-border bg-accent/10 px-4 py-2 text-xs sm:px-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-foreground">
                <Badge variant="secondary" className="border border-accent/30 bg-background font-mono text-[10px] font-semibold uppercase tracking-wide text-accent">
                  {t.demoModeBadge}
                </Badge>
                <span className="tabular-nums text-muted-foreground">
                  {quota
                    ? t.demoQuotaLine
                        .replace("{clipsUsed}", String(quota.clipsUsed))
                        .replace("{clipsLimit}", String(quota.clipsLimit))
                        .replace("{jobsUsed}", String(quota.jobsUsed))
                        .replace("{jobsLimit}", String(quota.jobsLimit))
                        .replace("{previewsUsed}", String(quota.previewsUsed))
                        .replace("{previewsLimit}", String(quota.previewsLimit))
                    : t.demoSignupIntro}
                </span>
              </div>
              <a
                href={DESKTOP_DOWNLOAD_URL}
                target="_blank"
                rel="noreferrer"
                onClick={() => trackUserEvent("desktop_cta_clicked", { source: "demo_banner" })}
                className="inline-flex items-center gap-1 font-medium text-accent underline-offset-4 hover:underline"
              >
                {t.demoDesktopCta}
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </a>
            </div>
          </div>
        )}
        <main id="main-content" className={`mx-auto w-full flex-1 px-3 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-4 sm:pt-4 sm:pb-[max(1.5rem,env(safe-area-inset-bottom))] ${editorWorkspace ? "max-w-none lg:px-4" : "max-w-[1600px] lg:px-7"}`}>
          <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-card focus:px-4 focus:py-3 focus:text-foreground focus:ring-2 focus:ring-ring">{t.skipToContent}</a>
          {children}
          <footer className="mt-8 flex flex-col items-center justify-between gap-2 border-t border-border pt-5 text-xs text-muted-foreground sm:flex-row">
            <div className="flex items-center gap-3">
              <span>© DartClip</span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => setFeedbackOpen(true)}
                className="inline-flex min-h-9 items-center gap-1.5 text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline sm:min-h-0"
              >
                <MessageSquare className="size-3.5" aria-hidden="true" />
                {t.feedbackFooterLink}
              </button>
            </div>
            <span>{t.appDesc}</span>
          </footer>
        </main>
      </div>
    </div>
    <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} />
  </WorkspaceUserContext.Provider>
}
