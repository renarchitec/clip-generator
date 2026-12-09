import { useEffect, useRef } from "react"
import type { ReactNode } from "react"
import { SITE_CONFIG } from "../data/site-config.ts"
import type { LandingCopy, Locale } from "../data/translations.ts"
import {
  CloseIcon,
  CoffeeCupIcon,
  ExternalLinkIcon,
  GithubIcon,
} from "./Icons.tsx"

interface ModalFrameProps {
  open: boolean
  titleId: string
  closeLabel: string
  onClose: () => void
  children: ReactNode
}

function ModalFrame({
  open,
  titleId,
  closeLabel,
  onClose,
  children,
}: ModalFrameProps) {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!open) return

    const previousFocus = document.activeElement as HTMLElement | null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"

    closeBtnRef.current?.focus()

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        onClose()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
      document.body.style.overflow = previousOverflow
      previousFocus?.focus?.()
    }
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--modal-backdrop)] p-4 backdrop-blur-[2px] dark:backdrop-blur-none"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="animate-dialog-in relative max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-[16px] bg-[var(--surface)] p-5 text-[var(--ink)] shadow-[var(--modal-shadow)] sm:p-6"
      >
        <button
          ref={closeBtnRef}
          type="button"
          onClick={onClose}
          aria-label={closeLabel}
          className="absolute right-4 top-4 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-[8px] bg-[var(--surface-2)] text-[var(--ink-subtle)] transition-colors hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
        >
          <CloseIcon size={17} />
        </button>

        {children}
      </div>
    </div>
  )
}

export interface DonateDialogProps {
  open: boolean
  locale: Locale
  copy: LandingCopy["donate"]
  showRepoLink?: boolean
  onClose: () => void
}

export function DonateDialog({
  open,
  locale,
  copy,
  showRepoLink = true,
  onClose,
}: DonateDialogProps) {
  const hasActiveChannel =
    Boolean(SITE_CONFIG.donate.primaryUrl) ||
    SITE_CONFIG.donate.channels.some((channel) => Boolean(channel.url))
  const qrChannels = SITE_CONFIG.donate.channels.filter(
    (channel) => Boolean(channel.url) && Boolean(channel.qrSrc),
  )
  const listChannels = SITE_CONFIG.donate.channels.filter(
    (channel) => !(Boolean(channel.url) && Boolean(channel.qrSrc)),
  )

  return (
    <ModalFrame
      open={open}
      titleId="donate-dialog-title"
      closeLabel={copy.dialog.closeLabel}
      onClose={onClose}
    >
      <div className="pr-10">
        <div className="coffee-trigger flex items-center gap-2.5">
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--accent-soft)] text-[var(--accent)]">
            <CoffeeCupIcon size={19} steaming />
          </span>
          <h2
            id="donate-dialog-title"
            className="font-display text-xl font-semibold leading-tight text-[var(--ink)]"
          >
            {copy.dialog.title}
          </h2>
        </div>

        <p className="mt-3 text-sm leading-relaxed text-[var(--ink-muted)]">
          {hasActiveChannel ? copy.dialog.subtitleReady : copy.dialog.subtitleNotReady}
        </p>
      </div>

      {/* QR Code Card for active channels with QR image */}
      {qrChannels.map((channel) => {
        const note = locale === "id" ? channel.noteId : channel.noteEn
        const displayUrl = channel.url?.replace(/^https?:\/\//, "") ?? ""
        return (
          <div
            key={channel.id}
            className="mt-4 flex flex-col items-center rounded-[14px] border border-[var(--border)] bg-[var(--surface-2)] px-4 py-5 text-center"
          >
            <div className="inline-flex rounded-[12px] bg-white p-3 shadow-sm">
              <img
                src={channel.qrSrc}
                alt={copy.dialog.qrAlt}
                width={196}
                height={196}
                className="h-[196px] w-[196px] rounded-[4px] object-contain"
              />
            </div>
            <p className="mt-3.5 text-sm font-semibold text-[var(--ink)]">
              {channel.name}
            </p>
            {displayUrl && (
              <p className="font-mono-spec mt-0.5 text-xs text-[var(--ink-muted)]">
                {displayUrl}
              </p>
            )}
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-muted)]">
              {copy.dialog.qrHint}
            </p>
            <p className="mt-0.5 text-[11px] text-[var(--ink-muted)]/85">
              {note}
            </p>
          </div>
        )
      })}

      {/* Primary Donation Link when configured */}
      {SITE_CONFIG.donate.primaryUrl && (
        <a
          href={SITE_CONFIG.donate.primaryUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-umami-event="cta_donate_saweria"
          className="coffee-trigger mt-4 inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[10px] bg-[var(--accent-solid)] px-4 text-sm font-semibold text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
        >
          <CoffeeCupIcon size={16} />
          <span>{copy.dialog.openChannelCta}</span>
          <ExternalLinkIcon size={15} />
        </a>
      )}

      {/* Additional Donation Channels List */}
      {listChannels.length > 0 && (
        <ul className="mt-4 space-y-2">
          {listChannels.map((channel) => {
            const note = locale === "id" ? channel.noteId : channel.noteEn
            if (channel.url) {
              return (
                <li key={channel.id}>
                  <a
                    href={channel.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex min-h-[56px] items-center justify-between gap-3 rounded-[10px] bg-[var(--surface-2)] px-4 py-3 transition-colors hover:bg-[var(--accent-soft)]"
                  >
                    <div>
                      <p className="text-sm font-semibold text-[var(--ink)]">
                        {channel.name}
                      </p>
                      <p className="text-xs text-[var(--ink-muted)]">{note}</p>
                    </div>
                    <ExternalLinkIcon size={16} className="shrink-0 text-[var(--accent)]" />
                  </a>
                </li>
              )
            }

            return (
              <li
                key={channel.id}
                aria-disabled="true"
                className="flex min-h-[56px] items-center justify-between gap-3 rounded-[10px] bg-[var(--surface-2)]/70 px-4 py-3 opacity-75"
              >
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-[var(--ink)]">{channel.name}</p>
                  <p className="text-xs text-[var(--ink-muted)]">{note}</p>
                </div>
                <span className="font-mono-spec shrink-0 rounded-[6px] bg-[var(--surface)] px-2 py-1 text-[10px] text-[var(--ink-muted)]">
                  {copy.dialog.channelNotReadyBadge}
                </span>
              </li>
            )
          })}
        </ul>
      )}

      {/* Plain GitHub link footer */}
      {showRepoLink && (
        <div className="mt-3">
          <a
            href={SITE_CONFIG.repoUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-[10px] bg-[var(--surface-2)] px-4 text-sm font-medium text-[var(--ink)] transition-colors hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
          >
            <GithubIcon size={16} />
            <span>{copy.dialog.repoCta}</span>
            <ExternalLinkIcon size={14} />
          </a>
        </div>
      )}
    </ModalFrame>
  )
}
