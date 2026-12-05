import { useEffect, useRef, useState, type RefObject } from "react"
import { CircleAlert, LoaderCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useSplitText } from "@/components/media-source-picker"
import {
  computeSecondaryPreviewTime,
  type EditorSourcePrep,
  type SecondarySourcePreview,
} from "@/lib/clip-editor"
import { apiUrl } from "@/lib/desktop"
import { useLanguage } from "@/lib/i18n"
import {
  resolveSplitSyncOffset,
  resolveTwoPanelPcts,
  sourceVideo,
  type SplitPanelFit,
  type SplitScreenClipSource,
  type SplitScreenConfig,
} from "@/lib/split-screen"
import { cn } from "@/lib/utils"

const DRIFT_CHECK_MS = 100
const DRIFT_TOLERANCE_SEC = 0.08

function clampVideoTargetTime(video: HTMLVideoElement, target: number, ended: boolean): number {
  const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null
  if (ended) return Math.max(0, Math.min(dur ?? Infinity, target) - 0.04)
  if (dur === null) return Math.max(0, target)
  return Math.max(0, Math.min(dur - 0.04, target))
}

function applySecondaryAudio(
  sec: HTMLVideoElement,
  volume: number,
  muted: boolean,
  silentPhase: boolean,
  autoplayMuted: boolean,
) {
  const clampedVol = Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : 0))
  sec.volume = clampedVol
  sec.muted = silentPhase || muted || clampedVol <= 0.001 || autoplayMuted
}

/** Synchronously starts secondary playback inside a user play gesture, falling back to muted if autoplay blocks audio. */
export function triggerSplitSecondaryPlay(input: {
  primary: HTMLVideoElement
  secondary: HTMLVideoElement | null
  trimStartSec: number
  trimEndSec: number
  primaryOffsetSec: number
  secondaryKind: SplitScreenClipSource["kind"]
  secondaryStartSec?: number | null
  secondarySegmentStartSec: number
  secondaryEndSec?: number | null
  secondaryTimelineOffset?: number | null
  secondaryDurationSec?: number | null
  syncOffsetSec: number
  secondaryVolume: number
  muted: boolean
}) {
  const { primary, secondary } = input
  if (!secondary || secondary.readyState < 1) return
  const duration =
    Number.isFinite(secondary.duration) && secondary.duration > 0
      ? secondary.duration
      : input.secondaryDurationSec ?? null
  const target = computeSecondaryPreviewTime({
    primaryTimeSec: input.primaryOffsetSec + primary.currentTime,
    trimStartSec: input.trimStartSec,
    trimEndSec: input.trimEndSec,
    secondaryKind: input.secondaryKind,
    secondaryStartSec: input.secondaryStartSec,
    secondarySegmentStartSec: input.secondarySegmentStartSec,
    secondaryEndSec: input.secondaryEndSec,
    secondaryTimelineOffset: input.secondaryTimelineOffset,
    syncOffsetSec: input.syncOffsetSec,
    secondaryDurationSec: duration,
  })
  const silent = target.state !== "playing"
  applySecondaryAudio(secondary, input.secondaryVolume, input.muted, silent, false)

  if (target.state !== "playing") {
    secondary.pause()
    secondary.currentTime = clampVideoTargetTime(
      secondary,
      target.elementTime,
      target.state === "ended",
    )
    return
  }

  const desired = clampVideoTargetTime(secondary, target.elementTime, false)
  if (Math.abs(secondary.currentTime - desired) > DRIFT_TOLERANCE_SEC) {
    secondary.currentTime = desired
  }
  const promise = secondary.play()
  if (promise && typeof promise.catch === "function") {
    promise.catch(() => {
      secondary.muted = true
      void secondary.play().catch(() => {})
    })
  }
}

/** Lightweight 48x48 blurred canvas backdrop for contain_blur video panels without opening a second media stream. */
function BlurredVideoBackdrop({
  videoRef,
  src,
}: {
  videoRef: RefObject<HTMLVideoElement | null>
  src?: string
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const media = videoRef.current
    const ctx = canvasRef.current?.getContext("2d")
    if (!media || !ctx) return

    const draw = () => {
      if (media.readyState < 2 || !media.videoWidth || !media.videoHeight) return
      ctx.drawImage(media, 0, 0, 48, 48)
    }

    draw()
    const events = ["loadeddata", "seeked", "timeupdate"] as const
    for (const name of events) media.addEventListener(name, draw)
    return () => {
      for (const name of events) media.removeEventListener(name, draw)
    }
  }, [videoRef, src])

  return (
    <canvas
      ref={canvasRef}
      width={48}
      height={48}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 size-full scale-110 object-cover opacity-55 blur-xl"
    />
  )
}

export function EditorSplitPreview({
  primaryVideoRef,
  secondaryVideoRef,
  splitScreen,
  secondaryClip,
  primarySrc,
  primaryBlocked = false,
  primaryPrep,
  primaryRetryPending = false,
  onRetryPrimary,
  secondarySource,
  secondarySegmentStartSec,
  secondaryRetryPending = false,
  onRetrySecondary,
  trimStartSec,
  trimEndSec,
  primaryOffsetSec,
  muted,
  onTogglePlay,
  onPrimaryLoadedMetadata,
  onPrimaryPlay,
  onPrimaryPause,
  onPrimaryEnded,
  onPrimaryTimeUpdate,
  className,
}: {
  primaryVideoRef: RefObject<HTMLVideoElement | null>
  secondaryVideoRef: RefObject<HTMLVideoElement | null>
  splitScreen: SplitScreenConfig
  secondaryClip: SplitScreenClipSource
  primarySrc?: string
  primaryBlocked?: boolean
  primaryPrep?: EditorSourcePrep | null
  primaryRetryPending?: boolean
  onRetryPrimary?: () => void
  secondarySource?: SecondarySourcePreview | null
  secondarySegmentStartSec: number
  secondaryRetryPending?: boolean
  onRetrySecondary?: () => void
  trimStartSec: number
  trimEndSec: number
  primaryOffsetSec: number
  muted: boolean
  onTogglePlay: () => void
  onPrimaryLoadedMetadata: (duration: number) => void
  onPrimaryPlay: () => void
  onPrimaryPause: () => void
  onPrimaryEnded: () => void
  onPrimaryTimeUpdate: (absoluteSec: number) => void
  className?: string
}) {
  const st = useSplitText()
  const { language } = useLanguage()
  const { topPct, bottomPct } = resolveTwoPanelPcts(splitScreen)
  const syncOffsetSec = resolveSplitSyncOffset(splitScreen)
  const isImageSecondary = secondaryClip.mediaType === "image"
  const secondaryPrep = secondarySource?.prep ?? null

  const secondaryUrl = isImageSecondary
    ? secondaryClip.mediaId
      ? apiUrl(`/media/${encodeURIComponent(secondaryClip.mediaId)}/file`)
      : undefined
    : secondarySource?.url
      ? apiUrl(secondarySource.url)
      : !secondarySource && (secondaryClip.kind === "upload" || secondaryClip.kind === "clip")
        ? sourceVideo(secondaryClip)
        : undefined

  const secondaryTimelineOffset = secondarySource?.timelineOffset ?? 0
  const { kind: secondaryKind, startSec: secondaryStartSec, endSec: secondaryEndSec } = secondaryClip
  const secondaryVolume = splitScreen.secondaryVolume ?? 0

  const [syncBadge, setSyncBadge] = useState<{
    state: "waiting" | "playing" | "ended"
    waitRemainingSec: number
  }>({ state: "playing", waitRemainingSec: 0 })
  const autoplayMutedRef = useRef(false)
  const audioRef = useRef({ muted, volume: secondaryVolume, silent: true })

  useEffect(() => {
    autoplayMutedRef.current = false
    audioRef.current.muted = muted
    audioRef.current.volume = secondaryVolume
    const secondary = secondaryVideoRef.current
    if (secondary) {
      applySecondaryAudio(secondary, secondaryVolume, muted, audioRef.current.silent, false)
    }
  }, [muted, secondaryVolume, secondaryUrl, secondaryVideoRef])

  useEffect(() => {
    if (isImageSecondary || primaryBlocked || !secondaryUrl) return
    const primary = primaryVideoRef.current
    const secondary = secondaryVideoRef.current
    if (!primary || !secondary) return

    let rafId = 0
    let lastCheck = 0

    const updateBadge = (state: "waiting" | "playing" | "ended", waitRemainingSec: number) => {
      const roundedWait = Math.round(waitRemainingSec * 10) / 10
      setSyncBadge((prev) =>
        prev.state === state && prev.waitRemainingSec === roundedWait
          ? prev
          : { state, waitRemainingSec: roundedWait },
      )
    }

    const syncNow = (forceSeek: boolean) => {
      if (secondary.readyState < 1) return
      const duration =
        Number.isFinite(secondary.duration) && secondary.duration > 0
          ? secondary.duration
          : secondaryClip.durationSec ?? null
      const target = computeSecondaryPreviewTime({
        primaryTimeSec: primaryOffsetSec + primary.currentTime,
        trimStartSec,
        trimEndSec,
        secondaryKind,
        secondaryStartSec,
        secondarySegmentStartSec,
        secondaryEndSec,
        secondaryTimelineOffset,
        syncOffsetSec,
        secondaryDurationSec: duration,
      })

      updateBadge(target.state, target.waitRemainingSec)
      const audio = audioRef.current
      audio.silent = target.state !== "playing"
      applySecondaryAudio(
        secondary,
        audio.volume,
        audio.muted,
        audio.silent,
        autoplayMutedRef.current,
      )

      const isPrimaryPlaying = !primary.paused && !primary.ended
      if (!isPrimaryPlaying || target.state !== "playing") {
        if (!secondary.paused) secondary.pause()
        const desired = clampVideoTargetTime(
          secondary,
          target.elementTime,
          target.state === "ended",
        )
        if (forceSeek || Math.abs(secondary.currentTime - desired) > 0.03) {
          secondary.currentTime = desired
        }
        return
      }

      const desired = clampVideoTargetTime(secondary, target.elementTime, false)
      if (forceSeek || Math.abs(secondary.currentTime - desired) > DRIFT_TOLERANCE_SEC) {
        secondary.currentTime = desired
      }
      if (secondary.paused) {
        const playResult = secondary.play()
        if (playResult && typeof playResult.catch === "function") {
          playResult.catch(() => {
            autoplayMutedRef.current = true
            secondary.muted = true
            void secondary.play().catch(() => {})
          })
        }
      }
    }

    const tick = (now: number) => {
      if (primary.paused || primary.ended) {
        rafId = 0
        return
      }
      if (now - lastCheck >= DRIFT_CHECK_MS) {
        lastCheck = now
        syncNow(false)
      }
      rafId = window.requestAnimationFrame(tick)
    }

    const startLoop = () => {
      window.cancelAnimationFrame(rafId)
      lastCheck = 0
      syncNow(false)
      rafId = window.requestAnimationFrame(tick)
    }

    const onPauseOrEnded = () => {
      window.cancelAnimationFrame(rafId)
      rafId = 0
      secondary.pause()
      syncNow(true)
    }

    const onForceSync = () => syncNow(true)

    syncNow(true)
    if (!primary.paused && !primary.ended) startLoop()

    primary.addEventListener("play", startLoop)
    primary.addEventListener("pause", onPauseOrEnded)
    primary.addEventListener("ended", onPauseOrEnded)
    primary.addEventListener("seeked", onForceSync)
    primary.addEventListener("loadedmetadata", onForceSync)
    primary.addEventListener("loadeddata", onForceSync)
    secondary.addEventListener("loadedmetadata", onForceSync)
    secondary.addEventListener("loadeddata", onForceSync)

    return () => {
      window.cancelAnimationFrame(rafId)
      primary.removeEventListener("play", startLoop)
      primary.removeEventListener("pause", onPauseOrEnded)
      primary.removeEventListener("ended", onPauseOrEnded)
      primary.removeEventListener("seeked", onForceSync)
      primary.removeEventListener("loadedmetadata", onForceSync)
      primary.removeEventListener("loadeddata", onForceSync)
      secondary.removeEventListener("loadedmetadata", onForceSync)
      secondary.removeEventListener("loadeddata", onForceSync)
    }
  }, [
    isImageSecondary,
    primaryBlocked,
    primaryOffsetSec,
    primarySrc,
    primaryVideoRef,
    secondaryClip.durationSec,
    secondaryKind,
    secondaryStartSec,
    secondarySegmentStartSec,
    secondaryEndSec,
    secondaryTimelineOffset,
    secondaryUrl,
    secondaryVideoRef,
    syncOffsetSec,
    trimStartSec,
    trimEndSec,
  ])

  if (primaryBlocked) {
    const isPreparing = primaryPrep?.status === "preparing"
    return (
      <div
        className={cn(
          "absolute inset-0 flex flex-col items-center justify-center gap-3 bg-zinc-950 px-5 text-center text-xs text-white/85",
          className,
        )}
      >
        {isPreparing ? (
          <>
            <LoaderCircle
              aria-hidden="true"
              className="size-7 animate-spin text-white/75 motion-reduce:animate-none"
            />
            <p className="max-w-[220px] leading-relaxed">{st.syncPrimaryPreparing}</p>
          </>
        ) : (
          <>
            <CircleAlert aria-hidden="true" className="size-7 text-amber-300" />
            <p className="max-w-[220px] leading-relaxed">
              {primaryPrep?.error ?? st.syncPrimaryUnavailable}
            </p>
            {onRetryPrimary && primaryPrep?.status === "failed" && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={primaryRetryPending}
                onClick={onRetryPrimary}
                className="min-h-11 sm:min-h-8"
              >
                {st.retry}
              </Button>
            )}
          </>
        )}
      </div>
    )
  }

  const renderPrimaryPanel = (pct: number, fit: SplitPanelFit) => (
    <div
      className="relative w-full overflow-hidden bg-black"
      style={{ height: `${pct}%` }}
    >
      {fit === "contain_blur" && primarySrc && (
        <BlurredVideoBackdrop videoRef={primaryVideoRef} src={primarySrc} />
      )}
      <video
        ref={primaryVideoRef}
        src={primarySrc}
        playsInline
        preload="metadata"
        onClick={onTogglePlay}
        className={cn(
          "relative z-10 size-full cursor-pointer",
          fit === "contain_blur" ? "object-contain" : "object-cover",
        )}
        onLoadedMetadata={(e) => {
          onPrimaryLoadedMetadata(e.currentTarget.duration)
        }}
        onPlay={onPrimaryPlay}
        onPause={onPrimaryPause}
        onEnded={onPrimaryEnded}
        onTimeUpdate={(e) => {
          onPrimaryTimeUpdate(primaryOffsetSec + e.currentTarget.currentTime)
        }}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-1.5 top-1.5 z-20 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-white"
      >
        {st.mainVideo} · {pct}%
      </span>
    </div>
  )

  const renderSecondaryPanel = (pct: number, fit: SplitPanelFit) => {
    const waitFormatted =
      language === "id"
        ? syncBadge.waitRemainingSec.toFixed(1).replace(".", ",")
        : syncBadge.waitRemainingSec.toFixed(1)

    return (
      <div
        className="relative w-full overflow-hidden bg-zinc-950"
        style={{ height: `${pct}%` }}
      >
        {isImageSecondary && secondaryUrl ? (
          <>
            {fit === "contain_blur" && (
              <img
                src={secondaryUrl}
                alt=""
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 size-full scale-110 object-cover opacity-55 blur-xl"
              />
            )}
            <img
              src={secondaryUrl}
              alt={secondaryClip.label || st.image}
              onClick={onTogglePlay}
              className={cn(
                "relative z-10 size-full cursor-pointer",
                fit === "contain_blur" ? "object-contain" : "object-cover",
              )}
            />
          </>
        ) : secondaryUrl ? (
          <>
            {fit === "contain_blur" && (
              <BlurredVideoBackdrop videoRef={secondaryVideoRef} src={secondaryUrl} />
            )}
            <video
              ref={secondaryVideoRef}
              src={secondaryUrl}
              playsInline
              preload="auto"
              onClick={onTogglePlay}
              className={cn(
                "relative z-10 size-full cursor-pointer",
                fit === "contain_blur" ? "object-contain" : "object-cover",
              )}
            />
            {syncBadge.state === "waiting" && syncBadge.waitRemainingSec > 0.02 && (
              <span
                role="status"
                className="pointer-events-none absolute right-1.5 top-1.5 z-20 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-[#5CE1C4]"
              >
                {st.syncWaiting.replace("{sec}", waitFormatted)}
              </span>
            )}
          </>
        ) : secondaryPrep?.status === "preparing" ? (
          <div className="flex size-full flex-col items-center justify-center gap-2 px-4 text-center text-[11px] text-white/85">
            <LoaderCircle
              aria-hidden="true"
              className="size-5 animate-spin text-white/75 motion-reduce:animate-none"
            />
            <p className="max-w-[200px] leading-snug">{st.syncPreparing}</p>
          </div>
        ) : (
          <div className="flex size-full flex-col items-center justify-center gap-2 px-4 text-center text-[11px] text-white/85">
            <CircleAlert aria-hidden="true" className="size-5 text-amber-300" />
            <p className="max-w-[200px] leading-snug">
              {secondaryPrep?.error ?? st.syncPreviewUnavailable}
            </p>
            {onRetrySecondary &&
              secondaryClip.kind === "url" &&
              secondaryPrep?.status !== "unavailable" && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={secondaryRetryPending}
                  onClick={onRetrySecondary}
                  className="min-h-11 sm:min-h-7 sm:text-[11px]"
                >
                  {st.retry}
                </Button>
              )}
          </div>
        )}

        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-1.5 top-1.5 z-20 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-white"
        >
          {st.broll} · {pct}%
        </span>
      </div>
    )
  }

  return (
    <div
      data-testid="editor-split-preview"
      className={cn(
        "absolute inset-0 flex flex-col overflow-hidden bg-black select-none",
        className,
      )}
    >
      {splitScreen.swap ? (
        <>
          {renderSecondaryPanel(topPct, splitScreen.secondaryFit)}
          {renderPrimaryPanel(bottomPct, splitScreen.primaryFit)}
        </>
      ) : (
        <>
          {renderPrimaryPanel(topPct, splitScreen.primaryFit)}
          {renderSecondaryPanel(bottomPct, splitScreen.secondaryFit)}
        </>
      )}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 z-20 border-t border-white/35"
        style={{ top: `${topPct}%` }}
      />
    </div>
  )
}
