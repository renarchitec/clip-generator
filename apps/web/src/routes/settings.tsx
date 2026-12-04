import { DesktopSettings } from "@/components/desktop-settings"
import { ImageGenSettings } from "@/components/image-gen-settings"
import { useRuntime } from "@/lib/use-runtime"
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { WorkspaceShell } from "@/components/chrome"
import { AccountPassword } from "@/components/account-password"
import { DeveloperApps } from "@/components/developer-apps"
import { SocialAccounts, type SocialPlatform } from "@/components/social-accounts"
import { WatermarkManager } from "@/components/watermark-manager"
import { OutroManager } from "@/components/outro-manager"
import { MediaLibraryManager } from "@/components/media-library-manager"
import { ApiTokens } from "@/components/api-tokens"
import { WorkspaceManagerList } from "@/components/workspace-manager-dialog"
import { YtdlpCookies } from "@/components/ytdlp-cookies"
import type { User } from "@/lib/api"
import { getCurrentUser } from "@/lib/auth"
import { useT } from "@/lib/i18n"

const PLATFORMS: readonly SocialPlatform[] = ["youtube", "instagram", "tiktok"]
const ERROR_CODES = ["not_configured", "invalid_state", "missing_code", "token_exchange", "channel_fetch", "channel_not_found", "oauth_start", "oauth_failed"] as const
type SocialErrorCode = (typeof ERROR_CODES)[number]
type SettingsSearch = { connected?: SocialPlatform; social_error?: string }

export const Route = createFileRoute("/settings")({
  validateSearch: (search: Record<string, unknown>): SettingsSearch => ({
    connected: PLATFORMS.includes(search.connected as SocialPlatform) ? (search.connected as SocialPlatform) : undefined,
    social_error: typeof search.social_error === "string" && search.social_error ? search.social_error : undefined,
  }),
  beforeLoad: async ({ location }) => {
    const user = await getCurrentUser()
    if (!user) throw redirect({ to: "/login", search: { redirect: location.href } })
    return { user }
  },
  component: SettingsPage,
})

function SettingsPage() {
  const { user } = Route.useRouteContext() as { user: User }
  const search = Route.useSearch()
  const navigate = useNavigate()
  const t = useT()
  const { isDesktop, publishEnabled } = useRuntime()
  const handled = useRef<string | null>(null)

  useEffect(() => {
    const key = `${search.connected ?? ""}|${search.social_error ?? ""}`
    if (!publishEnabled || key === "|" || handled.current === key) return
    handled.current = key
    if (search.connected) {
      toast.success(t.socialConnectedToast.replace("{platform}", t.socialPlatforms[search.connected]))
    } else if (search.social_error) {
      const code = (ERROR_CODES as readonly string[]).includes(search.social_error) ? (search.social_error as SocialErrorCode) : "oauth_failed"
      toast.error(t.socialErrors[code])
    }
    void navigate({ to: "/settings", search: {}, replace: true })
  }, [search.connected, search.social_error, navigate, t, publishEnabled])

  const sections: Array<{ id: string; label: string }> = [
    isDesktop ? { id: "desktop", label: t.desktop.aiHeading } : null,
    !isDesktop ? { id: "image-gen", label: t.imageGenSettings.heading } : null,
    !isDesktop && publishEnabled ? { id: "developer-apps", label: t.developerApps.heading } : null,
    publishEnabled ? { id: "accounts", label: t.connectedAccounts } : null,
    { id: "workspaces", label: t.workspaces.title },
    { id: "watermark", label: t.watermarkLibrary },
    { id: "outro", label: t.outroLibrary },
    { id: "images", label: t.imageLibrary },
    isDesktop ? null : { id: "password", label: t.accountPassword.heading },
    { id: "api-tokens", label: t.apiTokens.heading },
  ].filter((section) => section !== null)
  const active = useActiveSection(sections.map((section) => section.id))
  const demoHint = user.role === "demo" ? ` ${t.demoAssetHint.replace("{watermarks}", "2").replace("{outros}", "1")}` : ""

  return <WorkspaceShell user={user}>
    <div className="mx-auto w-full max-w-6xl">
      <header className="mb-8 border-b border-border pb-6">
        <h2 className="font-display text-3xl font-medium tracking-[-.045em]">{t.settings}</h2>
        <p className="mt-2 max-w-2xl text-sm text-muted-foreground">{isDesktop ? t.desktop.settingsIntro : t.settingsIntro}</p>
      </header>
      <div className="lg:grid lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-10 xl:grid-cols-[13rem_minmax(0,1fr)] xl:gap-12">
        <nav aria-label={t.settingsSectionsNav} className="hidden lg:block">
          <ul className="sticky top-24 space-y-0.5 border-l border-border">
            {sections.map((section) => <li key={section.id}>
              <a href={`#${section.id}`} aria-current={active === section.id ? "location" : undefined} onClick={(event) => {
                // Hash links collide with the desktop build's hash router, so scroll by hand.
                event.preventDefault()
                document.getElementById(section.id)?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" })
              }} className={`-ml-px block border-l-2 py-1.5 pr-2 pl-3 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${active === section.id ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:border-border hover:text-foreground"}`}>{section.label}</a>
            </li>)}
          </ul>
        </nav>
        <div className="min-w-0 space-y-10">
          {isDesktop && <div id="desktop" className="scroll-mt-24"><DesktopSettings /></div>}
          {!isDesktop && <div id="image-gen" className="scroll-mt-24"><ImageGenSettings /></div>}
          {!isDesktop && user.role !== "demo" && <div id="ytdlp-cookies" className="scroll-mt-24 rounded-xl border border-border bg-card p-4 sm:p-5"><YtdlpCookies /></div>}
          {!isDesktop && publishEnabled && <div id="developer-apps" className="scroll-mt-24"><DeveloperApps /></div>}
          {publishEnabled && <div id="accounts" className="scroll-mt-24"><SocialAccounts /></div>}
          <section id="workspaces" aria-labelledby="workspaces-heading" className="scroll-mt-24">
            <div className="mb-4">
              <h3 id="workspaces-heading" className="font-display text-lg font-medium tracking-[-.02em]">{t.workspaces.title}</h3>
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{t.workspaces.intro}</p>
            </div>
            <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
              <WorkspaceManagerList />
            </div>
          </section>
          <div className="grid gap-10 2xl:grid-cols-2 2xl:gap-8">
            <section id="watermark" aria-labelledby="watermark-library-heading" className="min-w-0 scroll-mt-24">
              <div className="mb-4">
                <h3 id="watermark-library-heading" className="font-display text-lg font-medium tracking-[-.02em]">{t.watermarkLibrary}</h3>
                <p className="mt-1 text-sm text-muted-foreground">{t.watermarkLibraryIntro}{demoHint}</p>
              </div>
              <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
                <WatermarkManager selectedId={null} onSelect={() => {}} />
              </div>
            </section>
            <section id="outro" aria-labelledby="outro-library-heading" className="min-w-0 scroll-mt-24">
              <div className="mb-4">
                <h3 id="outro-library-heading" className="font-display text-lg font-medium tracking-[-.02em]">{t.outroLibrary}</h3>
                <p className="mt-1 text-sm text-muted-foreground">{t.outroLibraryIntro}{demoHint}</p>
              </div>
              <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
                <OutroManager />
              </div>
            </section>
          </div>
          <section id="images" aria-labelledby="image-library-heading" className="scroll-mt-24">
            <div className="mb-4">
              <h3 id="image-library-heading" className="font-display text-lg font-medium tracking-[-.02em]">{t.imageLibrary}</h3>
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{t.imageLibraryIntro}</p>
            </div>
            <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
              <MediaLibraryManager />
            </div>
          </section>
          {!isDesktop && <div id="password" className="scroll-mt-24"><AccountPassword /></div>}
          <section id="api-tokens" aria-labelledby="api-tokens-heading" className="scroll-mt-24">
            <div className="mb-4">
              <h3 id="api-tokens-heading" className="font-display text-lg font-medium tracking-[-.02em]">{t.apiTokens.heading}</h3>
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{t.apiTokens.intro}</p>
            </div>
            <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
              <ApiTokens />
            </div>
          </section>
        </div>
      </div>
    </div>
  </WorkspaceShell>
}

/** Tracks which settings section sits under the sticky header, for the section nav. */
function useActiveSection(ids: string[]) {
  const [active, setActive] = useState(ids[0] ?? "")
  const key = ids.join(",")
  useEffect(() => {
    const targets = key.split(",").map((id) => document.getElementById(id)).filter((node): node is HTMLElement => node !== null)
    if (!targets.length || typeof IntersectionObserver === "undefined") return
    const visible = new Map<string, boolean>()
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) visible.set(entry.target.id, entry.isIntersecting)
      const first = targets.find((node) => visible.get(node.id))
      if (first) setActive(first.id)
    }, { rootMargin: "-96px 0px -55% 0px" })
    for (const node of targets) observer.observe(node)
    return () => observer.disconnect()
  }, [key])
  return active
}
