import type { ReactNode } from "react"
import { SignalInterruptedIcon, SignalOffIcon } from "./Icons.tsx"

export interface BroadcastErrorViewProps {
  variant: "404" | "500"
  timecode: string
  signalLabel: string
  statusText: string
  monitorFooter: string
  headingBefore: string
  headingAccent: string
  body: string
  requestedPath?: string
  pathLabel?: string
  topSlot?: ReactNode
  actions: ReactNode
  role?: "alert"
}

export function BroadcastErrorView({
  variant,
  timecode,
  signalLabel,
  statusText,
  monitorFooter,
  headingBefore,
  headingAccent,
  body,
  requestedPath,
  pathLabel,
  topSlot,
  actions,
  role,
}: BroadcastErrorViewProps) {
  const isServerError = variant === "500"

  return (
    <section className="py-10 sm:py-16 lg:py-24">
      <div className="mx-auto max-w-[1080px] px-4 sm:px-6 lg:px-8">
        {topSlot ? <div className="mb-6">{topSlot}</div> : null}

        <div
          role={role}
          className="grid grid-cols-1 items-center gap-8 md:grid-cols-12 md:gap-10 lg:gap-12"
        >
          <div className="hero-stagger-1 min-w-0 md:col-span-5">
            <div className="studio-frame overflow-hidden border border-[var(--stage-border-strong)]">
              <div className="flex items-center justify-between gap-3 border-b border-[var(--stage-border)] bg-[var(--stage-bar)] px-4 py-2.5">
                <span className="font-mono-spec inline-flex min-w-0 items-center gap-2 text-[11px] font-medium tracking-[0.12em] text-[var(--stage-ink)]">
                  {isServerError ? (
                    <SignalInterruptedIcon size={15} className="shrink-0 text-[var(--stage-accent)]" />
                  ) : (
                    <SignalOffIcon size={15} className="shrink-0 text-[var(--stage-accent)]" />
                  )}
                  <span className="truncate">{signalLabel}</span>
                </span>
                <span className="font-mono-spec shrink-0 rounded-[5px] border border-[var(--stage-border-strong)] bg-[var(--stage-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--stage-subtle)]">
                  HTTP {variant}
                </span>
              </div>

              <div className="relative p-4 sm:p-5">
                <div className="relative flex aspect-[16/10] flex-col items-center justify-center overflow-hidden rounded-[10px] bg-[var(--stage-surface)] px-5 py-6 text-center md:aspect-[4/3]">
                  <div
                    aria-hidden="true"
                    className="reticle-corners reticle-corners-inset pointer-events-none"
                  />
                  <div
                    aria-hidden="true"
                    className="error-scan-sweep pointer-events-none absolute inset-x-0 top-0 h-16 bg-gradient-to-b from-transparent via-[var(--stage-accent-soft)] to-transparent"
                  />

                  <svg
                    aria-hidden="true"
                    focusable="false"
                    viewBox="0 0 240 64"
                    className="mb-4 h-12 w-full max-w-[216px] text-[var(--stage-subtle)]"
                    fill="none"
                  >
                    {isServerError ? (
                      <>
                        <path
                          d="M8 32h52l12-18 14 36 12-18h14"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <path
                          d="M120 12v40"
                          stroke="currentColor"
                          strokeWidth="1.25"
                          strokeDasharray="3 4"
                          opacity="0.55"
                        />
                        <path
                          d="M132 32h100"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeDasharray="6 6"
                          opacity="0.5"
                        />
                        <circle cx="120" cy="32" r="3.5" fill="currentColor" />
                      </>
                    ) : (
                      <>
                        <rect
                          x="14"
                          y="16"
                          width="56"
                          height="32"
                          rx="4"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          opacity="0.45"
                        />
                        <rect
                          x="84"
                          y="12"
                          width="72"
                          height="40"
                          rx="5"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          strokeDasharray="5 4"
                        />
                        <path
                          d="M112 32h16M120 24v16"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                        />
                        <rect
                          x="170"
                          y="16"
                          width="56"
                          height="32"
                          rx="4"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          opacity="0.45"
                        />
                      </>
                    )}
                  </svg>

                  <p className="font-mono-spec text-[clamp(1.75rem,3vw,2.25rem)] font-medium leading-none tracking-[0.06em] text-[var(--stage-ink)]">
                    {timecode}
                  </p>
                  <p className="font-mono-spec mt-2.5 text-[11px] font-medium tracking-[0.14em] text-[var(--stage-muted)]">
                    {statusText}
                  </p>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-[var(--stage-border)] bg-[var(--stage-subbar)] px-4 py-2 font-mono-spec text-[11px] text-[var(--stage-muted)]">
                <span>00:00:00</span>
                <span className="truncate">{monitorFooter}</span>
                <span>{timecode}</span>
              </div>
            </div>
          </div>

          <div className="min-w-0 md:col-span-7">
            <h1 className="hero-stagger-1 font-display text-balance text-[clamp(1.9rem,3.6vw,3rem)] font-semibold leading-[1.08] tracking-[-0.03em] text-[var(--ink)]">
              {headingBefore}
              {headingAccent ? (
                <>
                  {" "}
                  <em className="font-editorial font-normal italic text-[var(--accent)]">
                    {headingAccent}
                  </em>
                </>
              ) : null}
            </h1>

            <p className="hero-stagger-2 mt-4 max-w-xl text-pretty text-base leading-relaxed text-[var(--ink-muted)] sm:text-[17px]">
              {body}
            </p>

            {requestedPath ? (
              <div className="hero-stagger-2 mt-5 flex items-start gap-2.5 rounded-[8px] border border-[var(--border-strong)] bg-[var(--surface)] px-3.5 py-2.5">
                {pathLabel ? (
                  <span className="font-mono-spec shrink-0 pt-0.5 text-[11px] font-medium uppercase tracking-[0.1em] text-[var(--ink-muted)]">
                    {pathLabel}
                  </span>
                ) : null}
                <code
                  title={requestedPath}
                  className="font-mono-spec min-w-0 flex-1 break-all text-xs leading-relaxed text-[var(--ink)] line-clamp-2"
                >
                  {requestedPath}
                </code>
              </div>
            ) : null}

            <div className="hero-stagger-3 mt-7">{actions}</div>
          </div>
        </div>
      </div>
    </section>
  )
}
