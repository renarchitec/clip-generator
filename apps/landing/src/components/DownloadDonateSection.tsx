import { useEffect, useRef, useState } from "react"
import { SITE_CONFIG } from "../data/site-config.ts"
import type { LandingCopy, Locale } from "../data/translations.ts"
import { getDistributionMode } from "../lib/feature-flags.ts"
import type { LandingFeatureFlags } from "../lib/feature-flags.ts"
import {
  AppleIcon,
  CheckIcon,
  CoffeeCupIcon,
  CopyIcon,
  ExternalLinkIcon,
  ServerIcon,
  TerminalPromptIcon,
  WindowsIcon,
} from "./Icons.tsx"
import { Reveal } from "./Reveal.tsx"

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall back to execCommand when Clipboard API is unavailable.
  }

  try {
    const textarea = document.createElement("textarea")
    textarea.value = text
    textarea.setAttribute("readonly", "")
    textarea.style.position = "fixed"
    textarea.style.opacity = "0"
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand("copy")
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

export interface DownloadDonateSectionProps {
  locale: Locale
  download: LandingCopy["download"]
  donate: LandingCopy["donate"]
  flags: LandingFeatureFlags
  onOpenDonate: () => void
}

export function DownloadDonateSection({
  locale,
  download,
  donate,
  flags,
  onOpenDonate,
}: DownloadDonateSectionProps) {
  const mode = getDistributionMode(flags)
  const isRepoOpen = mode === "repo-open"
  const desktopBuildUrl = SITE_CONFIG.repoGuides.desktopBuild[locale]
  const selfHostedGuideUrl = SITE_CONFIG.repoGuides.selfHosted[locale]
  const [copiedAiInstall, setCopiedAiInstall] = useState(false)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    setCopiedAiInstall(false)
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [locale])

  const handleCopyAiInstall = async () => {
    const ok = await copyTextToClipboard(download.aiInstall.command)
    if (!ok) return
    setCopiedAiInstall(true)
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
    }
    copyTimerRef.current = window.setTimeout(() => setCopiedAiInstall(false), 2000)
  }

  const aiCopyLabel = copiedAiInstall
    ? download.aiInstall.copiedLabel
    : download.aiInstall.copyLabel
  const noticeText =
    mode === "installers"
      ? download.freeNote
      : isRepoOpen
        ? download.repoOpenNotice
        : download.demoNotice
  const primaryDownloadCtaClass =
    "mt-6 inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-4 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] active:opacity-90"
  const repoCtaClass =
    "mt-6 inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface-2)]/85 px-4 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--accent-solid)] hover:text-[var(--accent-ink)] active:opacity-90"

  return (
    <section
      id="download"
      aria-labelledby="download-heading"
      className="scroll-mt-16 py-20 sm:py-24"
    >
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        <Reveal>
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-end lg:gap-10">
            <div className="lg:col-span-7">
              <p className="font-mono-spec text-xs font-medium uppercase tracking-widest text-[var(--accent)]">
                {download.kicker}
              </p>
              <h2
                id="download-heading"
                className="font-display mt-3 text-3xl font-semibold leading-[1.12] text-[var(--ink)] sm:text-4xl"
              >
                {download.heading}
              </h2>
              <p className="mt-3 max-w-xl text-base leading-relaxed text-[var(--ink-muted)]">
                {isRepoOpen ? download.repoOpenSubheading : download.subheading}
              </p>
            </div>

            <div className="lg:col-span-5">
              <div className="flex items-start gap-2.5 rounded-[12px] bg-[var(--accent-soft)] px-4 py-3.5 text-sm leading-relaxed text-[var(--ink-subtle)]">
                <CheckIcon size={16} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                <span>{noticeText}</span>
              </div>
            </div>
          </div>
        </Reveal>

        <div className="mt-8 grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3 lg:items-stretch">
          {/* macOS Card */}
          <Reveal delayMs={40} className="h-full min-w-0">
            <div className="flex h-full flex-col justify-between rounded-[14px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-[var(--card-shadow)] sm:p-6">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex h-10 w-10 items-center justify-center rounded-[10px] bg-[var(--surface-2)] text-[var(--ink)]">
                    <AppleIcon size={20} />
                  </span>
                  <span
                    className={`font-mono-spec rounded-[6px] px-2 py-0.5 text-[11px] ${
                      flags.appDownloads || isRepoOpen
                        ? "bg-[var(--accent-soft)] font-medium text-[var(--ink-subtle)]"
                        : "bg-[var(--surface-2)] text-[var(--ink-muted)]"
                    }`}
                  >
                    {flags.appDownloads
                      ? download.latestReleaseBadge
                      : isRepoOpen
                        ? download.localBuildBadge
                        : download.disabledBadge}
                  </span>
                </div>

                <h3 className="font-display mt-4 text-xl font-semibold text-[var(--ink)]">
                  {download.macosCard.title}
                </h3>
                <p className="font-mono-spec mt-1 text-xs text-[var(--ink-muted)]">
                  {SITE_CONFIG.downloads.macos.arch}
                </p>
                <p className="mt-2.5 text-sm leading-relaxed text-[var(--ink-muted)]">
                  {isRepoOpen
                    ? download.macosCard.localDescription
                    : download.macosCard.description}
                </p>
              </div>

              {flags.appDownloads ? (
                <a
                  href={SITE_CONFIG.downloads.macos.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-umami-event="cta_download_macos"
                  className={primaryDownloadCtaClass}
                >
                  <AppleIcon size={16} />
                  <span>{download.macosCard.cta}</span>
                  <ExternalLinkIcon size={14} />
                </a>
              ) : isRepoOpen ? (
                <a
                  href={desktopBuildUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-umami-event="cta_local_desktop_macos"
                  className={repoCtaClass}
                >
                  <AppleIcon size={16} />
                  <span>{download.macosCard.localCta}</span>
                  <ExternalLinkIcon size={14} />
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  className="mt-6 inline-flex min-h-[46px] w-full cursor-not-allowed items-center justify-center gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface-2)]/70 px-4 text-sm font-semibold text-[var(--ink-muted)] opacity-75"
                >
                  <AppleIcon size={16} />
                  <span>{download.disabledCta}</span>
                </button>
              )}
            </div>
          </Reveal>

          {/* Windows Card */}
          <Reveal delayMs={90} className="h-full min-w-0">
            <div className="flex h-full flex-col justify-between rounded-[14px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-[var(--card-shadow)] sm:p-6">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex h-10 w-10 items-center justify-center rounded-[10px] bg-[var(--surface-2)] text-[var(--ink)]">
                    <WindowsIcon size={18} />
                  </span>
                  <span
                    className={`font-mono-spec rounded-[6px] px-2 py-0.5 text-[11px] ${
                      flags.appDownloads || isRepoOpen
                        ? "bg-[var(--accent-soft)] font-medium text-[var(--ink-subtle)]"
                        : "bg-[var(--surface-2)] text-[var(--ink-muted)]"
                    }`}
                  >
                    {flags.appDownloads
                      ? download.latestReleaseBadge
                      : isRepoOpen
                        ? download.localBuildBadge
                        : download.disabledBadge}
                  </span>
                </div>

                <h3 className="font-display mt-4 text-xl font-semibold text-[var(--ink)]">
                  {download.windowsCard.title}
                </h3>
                <p className="font-mono-spec mt-1 text-xs text-[var(--ink-muted)]">
                  {SITE_CONFIG.downloads.windows.arch}
                </p>
                <p className="mt-2.5 text-sm leading-relaxed text-[var(--ink-muted)]">
                  {isRepoOpen
                    ? download.windowsCard.localDescription
                    : download.windowsCard.description}
                </p>
              </div>

              {flags.appDownloads ? (
                <a
                  href={SITE_CONFIG.downloads.windows.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-umami-event="cta_download_windows"
                  className={primaryDownloadCtaClass}
                >
                  <WindowsIcon size={15} />
                  <span>{download.windowsCard.cta}</span>
                  <ExternalLinkIcon size={14} />
                </a>
              ) : isRepoOpen ? (
                <a
                  href={desktopBuildUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-umami-event="cta_local_desktop_windows"
                  className={repoCtaClass}
                >
                  <WindowsIcon size={15} />
                  <span>{download.windowsCard.localCta}</span>
                  <ExternalLinkIcon size={14} />
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  className="mt-6 inline-flex min-h-[46px] w-full cursor-not-allowed items-center justify-center gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface-2)]/70 px-4 text-sm font-semibold text-[var(--ink-muted)] opacity-75"
                >
                  <WindowsIcon size={15} />
                  <span>{download.disabledCta}</span>
                </button>
              )}
            </div>
          </Reveal>

          {/* Self-hosted Card */}
          <Reveal delayMs={140} className="h-full min-w-0 md:col-span-2 lg:col-span-1">
            <div className="flex h-full flex-col justify-between rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface)] p-5 shadow-[var(--card-shadow)] sm:p-6">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex h-10 w-10 items-center justify-center rounded-[10px] bg-[var(--surface-2)] text-[var(--ink)]">
                    <ServerIcon size={19} />
                  </span>
                  <span
                    className={`font-mono-spec rounded-[6px] px-2 py-0.5 text-[11px] font-medium ${
                      flags.selfHosted
                        ? "bg-[var(--accent-soft)] text-[var(--ink-subtle)]"
                        : "bg-[var(--surface-2)] text-[var(--ink-muted)]"
                    }`}
                  >
                    {flags.selfHosted ? download.selfHostedCard.badge : download.disabledBadge}
                  </span>
                </div>

                <h3 className="font-display mt-4 text-xl font-semibold text-[var(--ink)]">
                  {download.selfHostedCard.title}
                </h3>
                <p className="font-mono-spec mt-1 text-xs text-[var(--ink-muted)]">
                  {download.selfHostedCard.arch}
                </p>
                <p className="mt-2.5 text-sm leading-relaxed text-[var(--ink-muted)]">
                  {download.selfHostedCard.description}
                </p>
              </div>

              {flags.selfHosted ? (
                <a
                  href={selfHostedGuideUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-umami-event="cta_self_host_github"
                  className={repoCtaClass}
                >
                  <span>{download.selfHostedCard.cta}</span>
                  <ExternalLinkIcon size={14} />
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  className="mt-6 inline-flex min-h-[46px] w-full cursor-not-allowed items-center justify-center gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--surface-2)]/70 px-4 text-sm font-semibold text-[var(--ink-muted)] opacity-75"
                >
                  <ServerIcon size={15} />
                  <span>{download.disabledCta}</span>
                </button>
              )}
            </div>
          </Reveal>
        </div>

        {flags.selfHosted && (
          <Reveal delayMs={150}>
            <div className="mt-5 rounded-[14px] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-[var(--card-shadow)] sm:px-5 sm:py-4">
              <div className="flex min-w-0 items-start gap-3.5">
                <span
                  aria-hidden="true"
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-[var(--surface-2)] text-[var(--ink)]"
                >
                  <TerminalPromptIcon size={18} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <p className="font-display text-base font-semibold leading-snug text-[var(--ink)]">
                      {download.aiInstall.heading}
                    </p>
                    <span className="font-mono-spec rounded-[6px] bg-[var(--surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-subtle)]">
                      {download.aiInstall.badge}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">
                    {download.aiInstall.description}
                  </p>
                  <div className="mt-2.5 flex min-w-0 items-center gap-2">
                    <code className="font-mono-spec min-w-0 flex-1 truncate rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)]/85 px-3 py-2.5 text-xs text-[var(--ink-subtle)]">
                      {download.aiInstall.command}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyAiInstall()}
                      data-umami-event="cta_copy_ai_install"
                      aria-label={aiCopyLabel}
                      title={aiCopyLabel}
                      data-tooltip={aiCopyLabel}
                      className={
                        copiedAiInstall
                          ? "icon-tooltip icon-tooltip-end inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[10px] border border-[var(--accent-solid)] bg-[var(--accent-solid)] text-[var(--accent-ink)] transition-colors"
                          : "icon-tooltip icon-tooltip-end inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent-solid)] hover:text-[var(--accent-ink)] active:scale-[0.96]"
                      }
                    >
                      {copiedAiInstall ? <CheckIcon size={17} /> : <CopyIcon size={17} />}
                    </button>
                    <span className="sr-only" role="status" aria-live="polite">
                      {copiedAiInstall ? download.aiInstall.copiedLabel : ""}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </Reveal>
        )}

        <Reveal delayMs={160}>
          <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            {flags.appDownloads ? (
              <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
                {download.releaseNotesHint}
              </p>
            ) : (
              <span />
            )}
            <a
              href="#requirements"
              className="font-mono-spec inline-flex min-h-[36px] shrink-0 items-center gap-1.5 text-xs text-[var(--ink-muted)] underline-offset-4 transition-colors hover:text-[var(--ink)] hover:underline"
            >
              <span>{download.requirementsJumpLabel}</span>
              <span aria-hidden="true">↓</span>
            </a>
          </div>
        </Reveal>

        {/* Interactive Buy Me a Coffee Strip */}
        <Reveal delayMs={180}>
          <div
            id="donate"
            className="coffee-trigger group mt-4 flex flex-col items-start justify-between gap-4 rounded-[14px] bg-[var(--surface-2)]/85 px-5 py-4 transition-colors hover:bg-[var(--surface-2)] sm:flex-row sm:items-center sm:px-6"
          >
            <div className="flex items-start gap-3.5 sm:items-center">
              <span
                aria-hidden="true"
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] bg-[var(--surface)] text-[var(--ink)] shadow-[var(--card-shadow)] transition-colors duration-200 group-hover:bg-[var(--accent-solid)] group-hover:text-[var(--accent-ink)] group-focus-within:bg-[var(--accent-solid)] group-focus-within:text-[var(--accent-ink)]"
              >
                <CoffeeCupIcon size={22} />
              </span>
              <div className="max-w-2xl">
                <p className="font-display text-base font-semibold leading-snug text-[var(--ink)]">
                  {donate.heading}
                </p>
                <p className="mt-0.5 text-sm leading-relaxed text-[var(--ink-muted)]">
                  {donate.inlineNote}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenDonate}
              data-umami-event="cta_donate_open"
              className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-2 rounded-[10px] bg-[var(--surface)] px-4 text-xs font-semibold text-[var(--ink)] shadow-[var(--card-shadow)] transition-colors hover:bg-[var(--accent-solid)] hover:text-[var(--accent-ink)]"
            >
              <CoffeeCupIcon size={16} />
              <span>{donate.triggerLabel}</span>
            </button>
          </div>
        </Reveal>
      </div>
    </section>
  )
}
