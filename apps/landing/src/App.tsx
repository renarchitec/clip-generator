import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Outlet,
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  useLocation,
} from "@tanstack/react-router"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { SITE_CONFIG } from "./data/site-config.ts"
import { getFeatureFlags } from "./lib/feature-flags.ts"
import {
  DEFAULT_OG_IMAGE_URL,
  buildHomeJsonLd,
  getHomeOgImageAlt,
  usePageSeo,
} from "./lib/seo.ts"
import {
  LandingSiteContext,
  scrollToSectionId,
  useLandingSite,
} from "./lib/site-context.tsx"
import type { LandingSiteContextValue } from "./lib/site-context.tsx"
import {
  CAPTION_PRESETS,
  CLEAN_FACECAM_CLIP,
  MARQUEE_CLIPS,
  REFRAME_MODES,
  SAMPLE_LINES,
  SHOWCASE_CLIPS,
  SHOWCASE_CLIPS_BY_MODE,
} from "./data/studio-presets.ts"
import { TRANSLATIONS } from "./data/translations.ts"
import type { Locale } from "./data/translations.ts"
import { DonateDialog } from "./components/ActionDialogs.tsx"
import { ErrorBoundary, RouteErrorFallback } from "./components/ErrorBoundary.tsx"
import { ArchitectureSection } from "./components/ArchitectureSection.tsx"
import { ClipStudio } from "./components/ClipStudio.tsx"
import type {
  CaptionPresetSpec,
  ClipStudioLabels,
  ReframeModeSpec,
} from "./components/ClipStudio.tsx"
import { DownloadDonateSection } from "./components/DownloadDonateSection.tsx"
import { FaqSection } from "./components/FaqSection.tsx"
import { Footer } from "./components/Footer.tsx"
import { HeroMonitor } from "./components/HeroMonitor.tsx"
import type { HeroMonitorLabels } from "./components/HeroMonitor.tsx"
import { ExternalLinkIcon, GithubIcon, GlobeIcon, PlayIcon } from "./components/Icons.tsx"
import { LlmComparisonSection } from "./components/LlmComparisonSection.tsx"
import { MarqueeShowcaseSection } from "./components/MarqueeShowcaseSection.tsx"
import { Navbar } from "./components/Navbar.tsx"
import type { ThemeMode } from "./components/Navbar.tsx"
import { Reveal } from "./components/Reveal.tsx"
import { DemoSection } from "./components/DemoSection.tsx"
import { SystemRequirementsSection } from "./components/SystemRequirementsSection.tsx"
import { WebDemoCtaSection } from "./components/WebDemoCtaSection.tsx"
import { validateBlogSearch } from "./lib/blog-search.ts"
import { NotFoundPage } from "./pages/NotFoundPage.tsx"

const LazyBlogListPage = lazyRouteComponent(
  () => import("./pages/BlogListPage.tsx"),
  "BlogListPage",
)

const LazyBlogPostPage = lazyRouteComponent(
  () => import("./pages/BlogPostPage.tsx"),
  "BlogPostPage",
)

const LazyChangelogPage = lazyRouteComponent(
  () => import("./pages/ChangelogPage.tsx"),
  "ChangelogPage",
)

const THEME_STORAGE_KEY = "dartclip-landing-theme"
const LOCALE_STORAGE_KEY = "dartclip-landing-locale"

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      retry: 1,
    },
  },
})

function getInitialTheme(): ThemeMode {
  if (typeof window === "undefined") return "dark"
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === "light" || saved === "dark") return saved
  } catch {
    // Ignore storage access errors
  }
  return document.documentElement.classList.contains("dark") ? "dark" : "light"
}

function getInitialLocale(): Locale {
  if (typeof window === "undefined") return "id"
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (saved === "id" || saved === "en") return saved
  } catch {
    // Ignore storage access errors
  }
  return "id"
}

function RootLayout() {
  const [locale, setLocale] = useState<Locale>(getInitialLocale)
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme)
  const [donateOpen, setDonateOpen] = useState<boolean>(false)
  const flags = useMemo(() => getFeatureFlags(), [])
  const location = useLocation()

  const copy = TRANSLATIONS[locale]

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark")
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme)
    } catch {
      // Ignore storage access errors
    }
  }, [theme])

  useEffect(() => {
    document.documentElement.lang = locale
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale)
    } catch {
      // Ignore storage access errors
    }
  }, [locale])

  useEffect(() => {
    const rawHash = (location.hash || window.location.hash).replace(/^#/, "").trim()
    if (rawHash && location.pathname === "/") return
    window.scrollTo({ top: 0, left: 0, behavior: "instant" })
  }, [location.pathname, location.hash])

  const toggleLocale = useCallback(() => {
    setLocale((prev) => (prev === "id" ? "en" : "id"))
  }, [])

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "dark" ? "light" : "dark"))
  }, [])

  const openDonate = useCallback(() => {
    setDonateOpen(true)
  }, [])

  const siteContext = useMemo<LandingSiteContextValue>(
    () => ({
      locale,
      theme,
      copy,
      flags,
      toggleLocale,
      toggleTheme,
      openDonate,
    }),
    [locale, theme, copy, flags, toggleLocale, toggleTheme, openDonate],
  )

  return (
    <LandingSiteContext.Provider value={siteContext}>
      <div id="top" className="min-h-screen bg-[var(--bg)] text-[var(--ink)]">
        <Navbar
          copy={copy}
          locale={locale}
          theme={theme}
          flags={flags}
          onToggleLocale={toggleLocale}
          onToggleTheme={toggleTheme}
        />

        <Outlet />

        <Footer
          copy={copy}
          theme={theme}
          flags={flags}
          onOpenDonate={openDonate}
        />

        <DonateDialog
          open={donateOpen}
          locale={locale}
          copy={copy.donate}
          showRepoLink={flags.selfHosted}
          onClose={() => setDonateOpen(false)}
        />
      </div>
    </LandingSiteContext.Provider>
  )
}

function HomePage() {
  const { locale, copy, flags, openDonate } = useLandingSite()
  const location = useLocation()

  const homeJsonLd = useMemo(() => buildHomeJsonLd(locale), [locale])

  usePageSeo({
    locale,
    title: copy.meta.title,
    description: copy.meta.description,
    canonicalUrl: `${SITE_CONFIG.siteUrl}/`,
    ogType: "website",
    ogImage: DEFAULT_OG_IMAGE_URL,
    ogImageAlt: getHomeOgImageAlt(locale),
    jsonLd: homeJsonLd,
  })

  useEffect(() => {
    const rawHash = (location.hash || window.location.hash).replace(/^#/, "").trim()
    if (!rawHash) return
    if (scrollToSectionId(rawHash)) return
    const timer = window.setTimeout(() => {
      scrollToSectionId(rawHash)
    }, 60)
    return () => window.clearTimeout(timer)
  }, [location.hash])

  const heroMonitorLabels = useMemo<Partial<HeroMonitorLabels>>(
    () => ({
      realRenderBadge: copy.hero.monitorLabels.realRenderBadge,
      playLabel: locale === "id" ? "Putar" : "Play",
      pauseLabel: locale === "id" ? "Jeda" : "Pause",
      playAria: copy.hero.monitorLabels.play,
      pauseAria: copy.hero.monitorLabels.pause,
      muteAria: copy.hero.monitorLabels.mute,
      unmuteAria: copy.hero.monitorLabels.unmute,
      clipSwitcherAria: copy.hero.monitorLabels.scene,
      platformViewLabel: copy.hero.monitorLabels.platformView,
      platformSwitcherAria: copy.hero.monitorLabels.platformSwitcherAria,
    }),
    [copy.hero.monitorLabels, locale],
  )

  const studioReframeModes = useMemo<readonly ReframeModeSpec[]>(
    () =>
      REFRAME_MODES.map((mode) => ({
        id: mode.id,
        label: locale === "id" ? mode.labelId : mode.labelEn,
        shortDesc: locale === "id" ? mode.descriptionId : mode.descriptionEn,
        verticalOnly: mode.aspectRatios.length === 1 && mode.aspectRatios[0] === "9:16",
        aspectRatios: mode.aspectRatios,
      })),
    [locale],
  )

  const studioCaptionPresets = useMemo<readonly CaptionPresetSpec[]>(
    () =>
      CAPTION_PRESETS.map((preset) => ({
        id: preset.id,
        label: preset.label,
        fontFamily: `"${preset.fontFamily}", sans-serif`,
        fontLabel: preset.fontFamily,
        primaryColor: preset.textColor,
        highlightColor: preset.highlightColor,
        outlineColor: preset.outlineColor,
        effect: preset.effect,
        uppercase: preset.uppercase,
        animate: preset.animate,
      })),
    [],
  )

  const studioLabels = useMemo<Partial<ClipStudioLabels>>(
    () => ({
      aspectTitle: copy.studio.aspectRatio,
      aspectGroupAria: copy.studio.aspectRatio,
      reframeTitle: copy.studio.reframeMode,
      reframeGroupAria: copy.studio.reframeMode,
      verticalOnlyNote: locale === "id" ? "Khusus 9:16" : "9:16 only",
      captionTitle: copy.studio.captionPreset,
      captionGroupAria: copy.studio.captionPreset,
      stageLabel: locale === "id" ? "Mode pratinjau studio" : "Studio preview mode",
      realOutputLabel: copy.studio.realOutputLabel,
      overlayPreviewLabel: copy.studio.overlayPreviewLabel,
      realRenderNote: copy.studio.realRenderNote,
      illustrationBadge: copy.studio.illustrationBadge,
      illustrationNote: copy.studio.illustrationNote,
      playCaptionLabel: locale === "id" ? "Putar" : "Play",
      pauseCaptionLabel: locale === "id" ? "Jeda" : "Pause",
      playCaptionAria: copy.studio.playbackToggle,
      pauseCaptionAria: copy.studio.playbackToggle,
      muteAria: copy.studio.muteLabel,
      unmuteAria: copy.studio.unmuteLabel,
      hookToggleLabel: copy.studio.hookToggle,
      hookToggleHint:
        locale === "id"
          ? "Kartu 0,9 detik Montserrat Bold dua warna dengan aksen kuning"
          : "0.9s two-tone Montserrat Bold intro card with yellow accent",
      hookInputLabel: copy.studio.hookInputLabel,
      hookInputPlaceholder: copy.studio.hookInputPlaceholder,
      hookEmptyAlert: copy.studio.hookEmptyError,
      hookEmptyBadge: locale === "id" ? "TEKS KOSONG" : "EMPTY HOOK",
      hookEmptyStageNote: copy.studio.hookEmptyError,
      hookResetLabel: copy.studio.resetLabel,
      hookIntroBadge: locale === "id" ? "0.0d - 0.9d KARTU PEMBUKA" : "0.0s - 0.9s HOOK INTRO",
      safeZoneLabel: copy.studio.safeZoneToggle,
      safeZoneHint:
        locale === "id"
          ? "Batas aman antarmuka TikTok, Reels, dan Shorts"
          : "TikTok, Reels, and Shorts UI overlap boundary guide",
      safeZoneTopLabel: "STATUS / NAV",
      safeZoneActionLabel: locale === "id" ? "AKSI" : "ACTIONS",
      safeZoneBottomLabel: locale === "id" ? "DESKRIPSI & AUDIO" : "CAPTION & AUDIO",
      watermarkLabel: copy.studio.watermarkToggle,
      watermarkHint:
        locale === "id"
          ? "Label identitas di sudut kiri atas klip"
          : "Channel handle badge anchored top-left",
      outroLabel: copy.studio.outroToggle,
      outroHint:
        locale === "id"
          ? "Sambungkan klip penutup 3 detik di akhir video"
          : "Append a 3-second closing clip tail on render",
      outroTailBadge: locale === "id" ? "+ Outro 3.0d" : "+ Outro 3.0s",
      clipTimelineBadge: locale === "id" ? "Klip Utama 10.0d" : "Main Clip 10.0s",
      specsTitle: locale === "id" ? "Spesifikasi Render" : "Render Specs",
      specResolution: copy.studio.specs.aspectRatio,
      specReframe: copy.studio.specs.reframeMode,
      specFont: copy.studio.specs.captionPreset,
      specLoudness: copy.studio.specs.audio,
      specAudioValue: locale === "id" ? "Audio seimbang" : "Balanced audio",
      specCodec: "Format",
      specCodecValue: locale === "id" ? "MP4 · Siap unggah" : "MP4 · Ready to post",
    }),
    [copy.studio, locale],
  )

  const defaultHookText =
    locale === "id"
      ? "MOMEN INI BIKIN SATU STREAM KAGET"
      : "THIS ONE MOMENT FLIPPED THE MATCH"

  return (
    <main id="main-content">
      {/* HERO SECTION: Asymmetric 12-col split, staggered entrance, real rendered clips */}
      <section className="py-12 sm:py-16 lg:py-20">
        <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 items-center gap-10 lg:grid-cols-12 lg:gap-10">
            {/* Left 5 cols: Editorial Headline + CTAs */}
            <div className="lg:col-span-5">
              <h1 className="hero-stagger-1 font-display text-[clamp(2.25rem,4.4vw,3.75rem)] font-semibold leading-[1.06] tracking-[-0.03em] text-[var(--ink)]">
                {copy.hero.headlineBefore}{" "}
                <em className="font-editorial font-normal italic text-[var(--accent)]">
                  {copy.hero.headlineAccent}
                </em>{" "}
                {copy.hero.headlineAfter}
              </h1>

              <p className="hero-stagger-2 mt-5 max-w-lg text-base leading-relaxed text-[var(--ink-muted)] sm:text-[17px]">
                {copy.hero.subheadline}
              </p>

              {flags.appDownloads ? (
                <>
                  <div className="hero-stagger-3 mt-7 flex flex-col gap-3 sm:flex-row sm:items-center">
                    <a
                      href="#download"
                      data-umami-event="cta_download_hero"
                      className="inline-flex min-h-[46px] items-center justify-center rounded-[10px] bg-[var(--accent-solid)] px-6 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                    >
                      {copy.hero.primaryCta}
                    </a>

                    <a
                      href={SITE_CONFIG.webDemoHeroUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-umami-event="cta_web_demo_hero"
                      className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface)] px-5 text-sm font-semibold text-[var(--ink)] shadow-[var(--card-shadow)] transition-colors hover:bg-[var(--surface-2)]"
                    >
                      <GlobeIcon size={15} className="text-[var(--accent)]" />
                      <span>{copy.hero.secondaryCta}</span>
                      <ExternalLinkIcon size={13} className="text-[var(--ink-muted)]" />
                    </a>
                  </div>

                  <div className="hero-stagger-4 mt-3.5">
                    <a
                      href="#demo"
                      data-umami-event="cta_watch_demo_hero"
                      className="inline-flex min-h-[44px] items-center gap-1.5 text-xs font-medium text-[var(--ink-subtle)] underline-offset-4 transition-colors hover:text-[var(--ink)] hover:underline sm:min-h-[32px]"
                    >
                      <PlayIcon size={12} className="text-[var(--accent)]" />
                      <span>{copy.hero.watchDemoCta}</span>
                    </a>
                  </div>

                  <p className="hero-stagger-4 font-mono-spec mt-3 text-xs text-[var(--ink-muted)]">
                    {copy.hero.metaLine}
                  </p>
                </>
              ) : (
                <>
                  <div className="hero-stagger-3 mt-7 flex flex-col gap-3 sm:flex-row sm:items-center">
                    <a
                      href={SITE_CONFIG.webDemoHeroUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-umami-event="cta_web_demo_hero"
                      className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-6 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                    >
                      <GlobeIcon size={15} />
                      <span>{copy.hero.secondaryCta}</span>
                      <ExternalLinkIcon size={14} />
                    </a>

                    <a
                      href="#demo"
                      data-umami-event="cta_watch_demo_hero"
                      className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface)] px-5 text-sm font-semibold text-[var(--ink)] shadow-[var(--card-shadow)] transition-colors hover:bg-[var(--surface-2)]"
                    >
                      <PlayIcon size={13} className="text-[var(--accent)]" />
                      <span>{copy.hero.watchDemoCta}</span>
                    </a>
                  </div>

                  {flags.selfHosted && (
                    <div className="hero-stagger-4 mt-3.5">
                      <a
                        href="#download"
                        data-umami-event="cta_repo_access_hero"
                        className="inline-flex min-h-[44px] items-center gap-1.5 text-xs font-medium text-[var(--ink-subtle)] underline-offset-4 transition-colors hover:text-[var(--ink)] hover:underline sm:min-h-[32px]"
                      >
                        <GithubIcon size={13} className="text-[var(--accent)]" />
                        <span>{copy.hero.repoAccessCta}</span>
                      </a>
                    </div>
                  )}

                  <p className="hero-stagger-4 font-mono-spec mt-3 text-xs text-[var(--ink-muted)]">
                    {flags.selfHosted ? copy.hero.repoMetaLine : copy.hero.demoMetaLine}
                  </p>
                </>
              )}
            </div>

            {/* Right 7 cols: Real DartClip Rendered Vertical Clips */}
            <div className="hero-stagger-4 lg:col-span-7">
              <HeroMonitor
                clips={SHOWCASE_CLIPS}
                locale={locale}
                labels={heroMonitorLabels}
              />
            </div>
          </div>
        </div>
      </section>

      {/* LIGHTWEIGHT NON-CLICKABLE GENERATED CLIPS MARQUEE */}
      <MarqueeShowcaseSection
        copy={copy.marquee}
        clips={MARQUEE_CLIPS}
        locale={locale}
      />

      {/* INTERACTIVE CLIP STUDIO SECTION */}
      <section
        id="studio"
        aria-labelledby="studio-heading"
        className="scroll-mt-16 py-20 sm:py-24"
      >
        <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
          <Reveal>
            <div className="max-w-2xl">
              <p className="font-mono-spec text-xs font-medium uppercase tracking-widest text-[var(--accent)]">
                {copy.studio.kicker}
              </p>
              <h2
                id="studio-heading"
                className="font-display mt-3 text-3xl font-semibold leading-[1.12] text-[var(--ink)] sm:text-4xl"
              >
                {copy.studio.heading}
              </h2>
              <p className="mt-3 text-base leading-relaxed text-[var(--ink-muted)]">
                {copy.studio.subheading}
              </p>
            </div>
          </Reveal>

          <Reveal delayMs={80} className="mt-8">
            <ClipStudio
              locale={locale}
              facecamClip={SHOWCASE_CLIPS_BY_MODE.facecam ?? CLEAN_FACECAM_CLIP}
              cleanFacecamClip={CLEAN_FACECAM_CLIP}
              reframeModes={studioReframeModes}
              captionPresets={studioCaptionPresets}
              sampleWords={SAMPLE_LINES[locale]}
              defaultHookText={defaultHookText}
              watermarkHandle="@dartclip"
              labels={studioLabels}
            />
          </Reveal>
        </div>
      </section>

      {/* PLATFORM DEMO VIDEO WITH 4 CLICKABLE CHAPTERS */}
      <DemoSection demo={copy.demo} />

      {/* WEB PLATFORM DEMO CTA BAND */}
      <WebDemoCtaSection webDemo={copy.webDemo} />

      {/* 5-COLUMN ACCESS-MODEL COMPARISON */}
      <ArchitectureSection architecture={copy.architecture} />

      {/* NO-LLM VS WITH-LLM CAPABILITY COMPARISON */}
      <LlmComparisonSection comparison={copy.llmComparison} />

      {/* FOCUSED FREE DOWNLOAD + SELF-HOSTED + CALM OPTIONAL DONATE STRIP */}
      <DownloadDonateSection
        locale={locale}
        download={copy.download}
        donate={copy.donate}
        flags={flags}
        onOpenDonate={openDonate}
      />

      {/* DESKTOP SYSTEM REQUIREMENTS SECTION */}
      <SystemRequirementsSection requirements={copy.systemRequirements} />

      {/* NUMBERED FAQ ACCORDION */}
      <FaqSection faq={copy.faq} />
    </main>
  )
}

const rootRoute = createRootRoute({
  component: RootLayout,
  notFoundComponent: NotFoundPage,
})

const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: HomePage,
})

const blogIndexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/blog",
  validateSearch: validateBlogSearch,
  component: LazyBlogListPage,
})

const blogPostRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/blog/$slug",
  component: LazyBlogPostPage,
})

const changelogRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/changelog",
  component: LazyChangelogPage,
})

const routeTree = rootRoute.addChildren([
  homeRoute,
  blogIndexRoute,
  blogPostRoute,
  changelogRoute,
])

export const router = createRouter({
  routeTree,
  defaultNotFoundComponent: NotFoundPage,
  defaultErrorComponent: RouteErrorFallback,
})

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router
  }
}

export function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ErrorBoundary>
  )
}

export default App
