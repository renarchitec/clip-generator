import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react"
import { CircleAlert, LoaderCircle, RotateCcw } from "lucide-react"
import { LayeredFreeCropCanvas } from "@/components/editor-crop-preview"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useSplitText } from "@/components/media-source-picker"
import {
  computeSecondaryPreviewTime,
  mapProxySecToSourceSec,
  mapSourceSecToProxySec,
  resolveEditorSourcePrepError,
  type EditorSourceErrorMessages,
  type EditorSourcePrep,
  type EditorSourceSegmentMap,
  type SecondarySourcePreview,
} from "@/lib/clip-editor"
import { apiUrl } from "@/lib/desktop"
import { splitScreenPanelMetrics, type LayeredFreeCrop } from "@/lib/free-crop"
import { useLanguage, useT } from "@/lib/i18n"
import { effectivePanelImage } from "@/lib/panel-images"
import type { PublicThreePanelImages, SplitPart } from "@clipper/shared"
import {
  computeSecondaryTrackPreviewTime,
  computeSplitPartsPreviewTime,
  activeSplitPartBanners,
  primaryOutputDuration,
  primarySourceToOutput,
  resolvePrimarySegments,
  resolveSecondarySegments,
} from "@/lib/split-cuts"
import {
  bannerImageRect,
  isSplitLoopSecondaryEffective,
  resolveSplitSyncOffset,
  resolveThreePanelFits,
  resolveThreePanelFrames,
  resolveThreePanelPcts,
  resolveTwoPanelPcts,
  sourceVideo,
  threePanelBannerSize,
  type MediaCutSegment,
  type SplitPanelFit,
  type SplitScreenClipSource,
  type SplitScreenConfig,
  type SplitScreenSegment,
  type ThreePanelFrame,
} from "@/lib/split-screen"
import { cn } from "@/lib/utils"

const DRIFT_CHECK_MS = 80
const DRIFT_TOLERANCE_SEC = 0.08
function clampVideoTargetTime(video: HTMLVideoElement, target: number, ended: boolean): number {
  const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null
  if (ended) return Math.max(0, Math.min(dur ?? Infinity, target) - 0.04)
  if (dur === null) return Math.max(0, target)
  return Math.max(0, Math.min(dur - 0.001, target))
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
  primarySegmentMap?: readonly EditorSourceSegmentMap[] | null
  secondaryKind: SplitScreenClipSource["kind"]
  secondaryStartSec?: number | null
  secondarySegmentStartSec: number
  secondaryEndSec?: number | null
  secondaryTimelineOffset?: number | null
  secondaryDurationSec?: number | null
  syncOffsetSec: number
  loopSecondary?: boolean
  secondaryVolume: number
  muted: boolean
  primarySegments?: MediaCutSegment[]
  secondarySegments?: SplitScreenSegment[]
  splitParts?: SplitPart[] | null
  allClips?: SplitScreenClipSource[]
  secondarySources?: Record<string, SecondarySourcePreview>
}) {
  const { primary, secondary } = input
  if (!secondary || secondary.readyState < 1) return
  const duration =
    Number.isFinite(secondary.duration) && secondary.duration > 0
      ? secondary.duration
      : input.secondaryDurationSec ?? null

  const absPrimary = mapProxySecToSourceSec(
    input.primarySegmentMap,
    input.primaryOffsetSec,
    primary.currentTime,
  )
  const target =
    input.primarySegments && input.splitParts && input.splitParts.length > 0 && input.allClips
      ? (() => {
          const mapped = primarySourceToOutput(input.primarySegments, absPrimary)
          const activeId = secondary.dataset.clipId
          const res = computeSplitPartsPreviewTime({
            outTimeSec: mapped.outTime,
            primarySegments: input.primarySegments,
            splitParts: input.splitParts,
            clips: input.allClips,
            secondarySources: input.secondarySources,
            secondaryDurations:
              activeId && duration != null ? { [activeId]: duration } : undefined,
          })
          if (!res || res.kind !== "broll") return null
          return res
        })()
      : input.primarySegments && input.secondarySegments && input.allClips
        ? (() => {
            const totalOut = primaryOutputDuration(input.primarySegments)
            const mapped = primarySourceToOutput(input.primarySegments, absPrimary)
            const activeId = secondary.dataset.clipId
            return computeSecondaryTrackPreviewTime({
              outTimeSec: mapped.outTime,
              clipDurationSec: totalOut,
              segments: input.secondarySegments,
              clips: input.allClips,
              syncOffsetSec: input.syncOffsetSec,
              loopSecondary: input.loopSecondary,
              secondarySources: input.secondarySources,
              secondaryDurations:
                activeId && duration != null ? { [activeId]: duration } : undefined,
            })
          })()
        : computeSecondaryPreviewTime({
            primaryTimeSec: absPrimary,
            trimStartSec: input.trimStartSec,
            trimEndSec: input.trimEndSec,
            secondaryKind: input.secondaryKind,
            secondaryStartSec: input.secondaryStartSec,
            secondarySegmentStartSec: input.secondarySegmentStartSec,
            secondaryEndSec: input.secondaryEndSec,
            secondaryTimelineOffset: input.secondaryTimelineOffset,
            syncOffsetSec: input.syncOffsetSec,
            loopSecondary: input.loopSecondary,
            secondaryDurationSec: duration,
          })

  if (!target) {
    secondary.pause()
    applySecondaryAudio(secondary, input.secondaryVolume, input.muted, true, false)
    return
  }

  if ("clipId" in target && target.clipId !== secondary.dataset.clipId) return
  const silent = target.state !== "playing"
  applySecondaryAudio(secondary, input.secondaryVolume, input.muted, silent, false)

  if (target.state !== "playing") {
    secondary.pause()
    secondary.currentTime = clampVideoTargetTime(
      secondary,
      target.elementTime,
      target.state === "ended" && !("clipId" in target),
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
  layeredFreeCrop,
  sourceDisplayWidth,
  sourceDisplayHeight,
  primaryPanel,
  secondaryClip,
  allClips,
  primarySegments,
  secondarySegments,
  splitParts,
  primarySrc,
  primaryBlocked = false,
  primaryPrep,
  primaryRetryPending = false,
  primaryRetryError,
  onRetryPrimary,
  secondarySource,
  secondarySources,
  secondarySegmentStartSec,
  secondaryRetryPending = false,
  secondaryRetryError,
  onRetrySecondary,
  trimStartSec,
  trimEndSec,
  primaryOffsetSec,
  primarySegmentMap,
  muted,
  onTogglePlay,
  onPrimaryLoadedMetadata,
  onPrimaryError,
  onPrimaryPlay,
  onPrimaryPause,
  onPrimaryEnded,
  onPrimaryTimeUpdate,
  className,
}: {
  primaryVideoRef: RefObject<HTMLVideoElement | null>
  secondaryVideoRef: RefObject<HTMLVideoElement | null>
  splitScreen: SplitScreenConfig
  layeredFreeCrop?: LayeredFreeCrop | null
  sourceDisplayWidth?: number
  sourceDisplayHeight?: number
  primaryPanel?: ReactNode
  secondaryClip: SplitScreenClipSource
  allClips?: SplitScreenClipSource[]
  primarySegments?: MediaCutSegment[]
  secondarySegments?: SplitScreenSegment[]
  splitParts?: SplitPart[] | null
  primarySrc?: string
  primaryBlocked?: boolean
  primaryPrep?: EditorSourcePrep | null
  primaryRetryPending?: boolean
  primaryRetryError?: string | null
  onRetryPrimary?: () => void
  secondarySource?: SecondarySourcePreview | null
  secondarySources?: Record<string, SecondarySourcePreview>
  secondarySegmentStartSec: number
  secondaryRetryPending?: boolean
  secondaryRetryError?: string | null
  onRetrySecondary?: (clipId?: string) => void
  trimStartSec: number
  trimEndSec: number
  primaryOffsetSec: number
  primarySegmentMap?: readonly EditorSourceSegmentMap[] | null
  muted: boolean
  onTogglePlay: () => void
  onPrimaryLoadedMetadata: (duration: number) => void
  onPrimaryError?: () => void
  onPrimaryPlay: () => void
  onPrimaryPause: () => void
  onPrimaryEnded: () => void
  onPrimaryTimeUpdate: (timeSec: number) => void
  className?: string
}) {
  const st = useSplitText()
  const t = useT()
  const { language } = useLanguage()
  const [emptyPartActive, setEmptyPartActive] = useState(false)
  const hasSplitParts = Boolean(splitParts && splitParts.length > 0)
  const sourceErrorMessages = useMemo<EditorSourceErrorMessages>(
    () => ({
      timeout: t.editorSourceErrorTimeout,
      truncated: t.editorSourceErrorTruncated,
      live_unsupported: t.editorSourceErrorLiveUnsupported,
      invalid_range: t.editorSourceErrorInvalidRange,
      download_failed: t.editorSourceErrorDownloadFailed,
    }),
    [
      t.editorSourceErrorDownloadFailed,
      t.editorSourceErrorInvalidRange,
      t.editorSourceErrorLiveUnsupported,
      t.editorSourceErrorTimeout,
      t.editorSourceErrorTruncated,
    ],
  )
  const { topPct, bottomPct } = resolveTwoPanelPcts(splitScreen)
  const panelMetrics = splitScreenPanelMetrics(splitScreen)
  const topStylePct = layeredFreeCrop ? panelMetrics.topStylePct : topPct
  const bottomStylePct = layeredFreeCrop ? panelMetrics.bottomStylePct : bottomPct
  const syncOffsetSec = resolveSplitSyncOffset(splitScreen)
  const loopSecondary = isSplitLoopSecondaryEffective({ ...splitScreen, clips: allClips?.length ? allClips : splitScreen.clips })

  const useCutSync = Boolean(primarySegments && primarySegments.length > 0)
  const resolvedPrimary = useMemo(
    () => resolvePrimarySegments(trimStartSec, trimEndSec, primarySegments),
    [trimStartSec, trimEndSec, primarySegments],
  )
  const totalOutDuration = useMemo(
    () => primaryOutputDuration(resolvedPrimary),
    [resolvedPrimary],
  )
  const resolvedClips = useMemo(
    () => (allClips && allClips.length > 0 ? allClips : splitScreen.clips),
    [allClips, splitScreen.clips],
  )
  const resolvedSecondary = useMemo(
    () =>
      resolveSecondarySegments(secondarySegments, resolvedClips, totalOutDuration, {
        loopSecondary,
      }),
    [loopSecondary, secondarySegments, resolvedClips, totalOutDuration],
  )
  const resolvedSecondarySources = useMemo(() => {
    if (secondarySources) return secondarySources
    if (secondarySource) return { [secondaryClip.id]: secondarySource }
    return undefined
  }, [secondarySources, secondarySource, secondaryClip.id])

  const [activeSecondaryClipId, setActiveSecondaryClipId] = useState<string>(
    () => resolvedSecondary[0]?.clipId ?? secondaryClip.id,
  )
  useEffect(() => {
    if (!resolvedClips.some((c) => c.id === activeSecondaryClipId)) {
      setActiveSecondaryClipId(resolvedSecondary[0]?.clipId ?? secondaryClip.id)
    }
  }, [activeSecondaryClipId, resolvedClips, resolvedSecondary, secondaryClip.id])

  const activeClip =
    resolvedClips.find((c) => c.id === activeSecondaryClipId) ?? secondaryClip
  const activeSecondarySource = resolvedSecondarySources?.[activeClip.id] ?? null
  const isImageSecondary = activeClip.mediaType === "image"
  const secondaryPrep = activeSecondarySource?.prep ?? null

  const secondaryUrl = isImageSecondary
    ? activeClip.mediaId
      ? apiUrl(`/media/${encodeURIComponent(activeClip.mediaId)}/file`)
      : undefined
    : activeSecondarySource?.url
      ? apiUrl(activeSecondarySource.url)
      : !activeSecondarySource &&
          (activeClip.kind === "upload" || activeClip.kind === "clip")
        ? sourceVideo(activeClip)
        : undefined

  const secondaryVolume = splitScreen.secondaryVolume ?? 0

  const [syncBadge, setSyncBadge] = useState<{
    state: "waiting" | "playing" | "ended"
    waitRemainingSec: number
  }>({ state: "playing", waitRemainingSec: 0 })
  const autoplayMutedRef = useRef(false)
  const audioRef = useRef({ muted, volume: secondaryVolume, silent: true })
  const secondaryDurationsRef = useRef<Record<string, number>>({})
  const lastSecondarySegRef = useRef<number>(-1)
  const lastCycleRef = useRef<number | null>(null)
  const callbacksRef = useRef({ onPrimaryTimeUpdate, onPrimaryEnded })
  callbacksRef.current = { onPrimaryTimeUpdate, onPrimaryEnded }

  // Keep audio updates isolated so volume drags never restart the sync RAF loop.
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
    if (primaryBlocked) return
    const primary = primaryVideoRef.current
    if (!primary) return

    let rafId = 0
    let lastDriftCheck = 0
    let programmaticPrimarySeek = false

    const updateBadge = (state: "waiting" | "playing" | "ended", waitRemainingSec: number) => {
      const roundedWait = Math.round(waitRemainingSec * 10) / 10
      setSyncBadge((prev) =>
        prev.state === state && prev.waitRemainingSec === roundedWait
          ? prev
          : { state, waitRemainingSec: roundedWait },
      )
    }

    const syncSecondaryNow = (forceSeek: boolean, overrideOutTime?: number) => {
      const secondary = secondaryVideoRef.current

      const absPrimary = mapProxySecToSourceSec(
        primarySegmentMap,
        primaryOffsetSec,
        primary.currentTime,
      )
      const outTime =
        overrideOutTime ?? primarySourceToOutput(resolvedPrimary, absPrimary).outTime

      const activeDur =
        secondary && secondary.readyState >= 1 &&
        Number.isFinite(secondary.duration) && secondary.duration > 0
          ? secondary.duration
          : null
      if (activeDur != null) {
        secondaryDurationsRef.current[activeClip.id] = activeDur
      }

      if (hasSplitParts && splitParts) {
        const partTarget = computeSplitPartsPreviewTime({
          outTimeSec: outTime,
          primarySegments: resolvedPrimary,
          splitParts,
          clips: resolvedClips,
          secondarySources: resolvedSecondarySources,
          secondaryDurations: secondaryDurationsRef.current,
        })
        if (!partTarget || partTarget.kind !== "broll") {
          setEmptyPartActive(true)
          if (secondary && !secondary.paused) secondary.pause()
          const audio = audioRef.current
          audio.silent = true
          if (secondary) {
            applySecondaryAudio(secondary, audio.volume, audio.muted, true, autoplayMutedRef.current)
          }
          return
        }
        setEmptyPartActive(false)
        if (partTarget.clipId && partTarget.clipId !== activeClip.id) {
          lastSecondarySegRef.current = partTarget.segmentIndex
          setActiveSecondaryClipId(partTarget.clipId)
          return
        }
        if (isImageSecondary || !secondaryUrl || !secondary || secondary.readyState < 1) return

        const segChanged = partTarget.segmentIndex !== lastSecondarySegRef.current
        lastSecondarySegRef.current = partTarget.segmentIndex
        const cycleChanged =
          typeof partTarget.cycleIndex === "number" && lastCycleRef.current !== partTarget.cycleIndex
        lastCycleRef.current = typeof partTarget.cycleIndex === "number" ? partTarget.cycleIndex : null

        updateBadge(partTarget.state, partTarget.waitRemainingSec)
        const audio = audioRef.current
        audio.silent = partTarget.state !== "playing"
        applySecondaryAudio(
          secondary,
          audio.volume,
          audio.muted,
          audio.silent,
          autoplayMutedRef.current,
        )

        const isPrimaryPlaying = !primary.paused && !primary.ended
        if (!isPrimaryPlaying || partTarget.state !== "playing") {
          if (!secondary.paused) secondary.pause()
          const desired = clampVideoTargetTime(secondary, partTarget.elementTime, false)
          if (forceSeek || segChanged || cycleChanged || Math.abs(secondary.currentTime - desired) > 0.03) {
            secondary.currentTime = desired
          }
          return
        }

        const desired = clampVideoTargetTime(secondary, partTarget.elementTime, false)
        if (
          forceSeek ||
          segChanged ||
          cycleChanged ||
          Math.abs(secondary.currentTime - desired) > DRIFT_TOLERANCE_SEC
        ) {
          secondary.currentTime = desired
        }
        if (secondary.paused) {
          const playPromise = secondary.play()
          if (playPromise && typeof playPromise.catch === "function") {
            playPromise.catch(() => {
              autoplayMutedRef.current = true
              secondary.muted = true
              void secondary.play().catch(() => {})
            })
          }
        }
        return
      }
      if (emptyPartActive) setEmptyPartActive(false)

      const target = useCutSync
        ? computeSecondaryTrackPreviewTime({
            outTimeSec: outTime,
            clipDurationSec: totalOutDuration,
            segments: resolvedSecondary,
            clips: resolvedClips,
            syncOffsetSec,
            loopSecondary,
            secondarySources: resolvedSecondarySources,
            secondaryDurations: secondaryDurationsRef.current,
          })
        : {
            clipId: activeClip.id,
            segmentIndex: 0,
            ...computeSecondaryPreviewTime({
              primaryTimeSec: absPrimary,
              trimStartSec,
              trimEndSec,
              secondaryKind: activeClip.kind,
              secondaryStartSec: activeClip.startSec,
              secondarySegmentStartSec,
              secondaryEndSec: activeClip.endSec,
              secondaryTimelineOffset: activeSecondarySource?.timelineOffset ?? 0,
              syncOffsetSec,
              loopSecondary,
              secondaryDurationSec: activeDur ?? activeClip.durationSec,
            }),
          }

      if (target.clipId && target.clipId !== activeClip.id) {
        lastSecondarySegRef.current = target.segmentIndex
        setActiveSecondaryClipId(target.clipId)
        return
      }
      if (isImageSecondary || !secondaryUrl || !secondary || secondary.readyState < 1) return

      const segChanged = target.segmentIndex !== lastSecondarySegRef.current
      lastSecondarySegRef.current = target.segmentIndex
      const cycleChanged =
        typeof target.cycleIndex === "number" && lastCycleRef.current !== target.cycleIndex
      lastCycleRef.current = typeof target.cycleIndex === "number" ? target.cycleIndex : null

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
          target.state === "ended" && !useCutSync,
        )
        if (forceSeek || segChanged || cycleChanged || Math.abs(secondary.currentTime - desired) > 0.03) {
          secondary.currentTime = desired
        }
        return
      }

      const desired = clampVideoTargetTime(secondary, target.elementTime, false)
      if (
        forceSeek ||
        segChanged ||
        cycleChanged ||
        Math.abs(secondary.currentTime - desired) > DRIFT_TOLERANCE_SEC
      ) {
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

    const checkPrimaryCutBoundary = (): boolean => {
      if (!useCutSync || resolvedPrimary.length === 0) return false
      const absPrimary = mapProxySecToSourceSec(
        primarySegmentMap,
        primaryOffsetSec,
        primary.currentTime,
      )
      const mapped = primarySourceToOutput(resolvedPrimary, absPrimary)
      if (mapped.ended) {
        primary.pause()
        secondaryVideoRef.current?.pause()
        callbacksRef.current.onPrimaryTimeUpdate(totalOutDuration)
        syncSecondaryNow(true, totalOutDuration)
        callbacksRef.current.onPrimaryEnded()
        return true
      }

      if (mapped.inGap && mapped.nextSegmentStartSource != null) {
        const nextProxyTime = mapSourceSecToProxySec(
          primarySegmentMap,
          primaryOffsetSec,
          mapped.nextSegmentStartSource,
        )
        programmaticPrimarySeek = Math.abs(primary.currentTime - nextProxyTime) > 1e-4
        primary.currentTime = nextProxyTime
        callbacksRef.current.onPrimaryTimeUpdate(mapped.outTime)
        syncSecondaryNow(false, mapped.outTime)
        return false
      }

      return false
    }

    const tick = (now: number) => {
      if (primary.paused || primary.ended) {
        rafId = 0
        return
      }
      if (programmaticPrimarySeek && !primary.seeking) {
        programmaticPrimarySeek = false
      }
      if (checkPrimaryCutBoundary()) {
        rafId = 0
        return
      }
      if (primary.playbackRate !== 1) primary.playbackRate = 1
      if (loopSecondary || now - lastDriftCheck >= DRIFT_CHECK_MS) {
        lastDriftCheck = now
        syncSecondaryNow(false)
      }
      rafId = window.requestAnimationFrame(tick)
    }

    const startLoop = () => {
      window.cancelAnimationFrame(rafId)
      lastDriftCheck = 0
      if (!checkPrimaryCutBoundary()) {
        syncSecondaryNow(false)
        rafId = window.requestAnimationFrame(tick)
      }
    }

    const onPauseOrEnded = () => {
      window.cancelAnimationFrame(rafId)
      rafId = 0
      programmaticPrimarySeek = false
      secondaryVideoRef.current?.pause()
      syncSecondaryNow(true)
    }

    const onForceSync = () => syncSecondaryNow(true)
    const onPrimarySeeked = () => {
      if (programmaticPrimarySeek) {
        programmaticPrimarySeek = false
        syncSecondaryNow(false)
        return
      }
      syncSecondaryNow(true)
    }

    syncSecondaryNow(true)
    if (!primary.paused && !primary.ended) startLoop()

    primary.addEventListener("play", startLoop)
    primary.addEventListener("pause", onPauseOrEnded)
    primary.addEventListener("ended", onPauseOrEnded)
    primary.addEventListener("seeked", onPrimarySeeked)
    primary.addEventListener("loadedmetadata", onForceSync)
    primary.addEventListener("loadeddata", onForceSync)
    const secondary = secondaryVideoRef.current
    secondary?.addEventListener("loadedmetadata", onForceSync)
    secondary?.addEventListener("loadeddata", onForceSync)

    return () => {
      window.cancelAnimationFrame(rafId)
      primary.removeEventListener("play", startLoop)
      primary.removeEventListener("pause", onPauseOrEnded)
      primary.removeEventListener("ended", onPauseOrEnded)
      primary.removeEventListener("seeked", onPrimarySeeked)
      primary.removeEventListener("loadedmetadata", onForceSync)
      primary.removeEventListener("loadeddata", onForceSync)
      primary.playbackRate = 1
      secondary?.removeEventListener("loadedmetadata", onForceSync)
      secondary?.removeEventListener("loadeddata", onForceSync)
    }
  }, [
    activeClip,
    activeSecondarySource?.timelineOffset,
    isImageSecondary,
    loopSecondary,
    primaryBlocked,
    primaryOffsetSec,
    primarySegmentMap,
    primarySrc,
    primaryVideoRef,
    resolvedClips,
    resolvedPrimary,
    resolvedSecondary,
    resolvedSecondarySources,
    secondarySegmentStartSec,
    secondaryUrl,
    secondaryVideoRef,
    syncOffsetSec,
    totalOutDuration,
    trimEndSec,
    trimStartSec,
    useCutSync,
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
              {primaryRetryError ||
                resolveEditorSourcePrepError(
                  primaryPrep,
                  sourceErrorMessages,
                  st.syncPrimaryUnavailable,
                )}
            </p>
            {onRetryPrimary && primaryPrep?.status === "failed" && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="secondary"
                    aria-label={st.retry}
                    disabled={primaryRetryPending}
                    onClick={onRetryPrimary}
                    className="size-11 sm:size-8"
                  >
                    <RotateCcw aria-hidden="true" className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{st.retry}</TooltipContent>
              </Tooltip>
            )}
          </>
        )}
      </div>
    )
  }

  const renderPrimaryPanel = (pct: number, stylePct: number, fit: SplitPanelFit) => (
    <div
      className="relative w-full overflow-hidden bg-black"
      style={{ height: `${stylePct}%` }}
    >
      {primaryPanel ?? <>
      {!layeredFreeCrop && fit === "contain_blur" && primarySrc && (
        <BlurredVideoBackdrop videoRef={primaryVideoRef} src={primarySrc} />
      )}
      <video
        ref={primaryVideoRef}
        src={primarySrc}
        playsInline
        preload="metadata"
        onClick={onTogglePlay}
        className={cn(
          layeredFreeCrop
            ? "pointer-events-none absolute inset-0 size-full opacity-0"
            : "relative z-10 size-full cursor-pointer",
          !layeredFreeCrop && (fit === "contain_blur" ? "object-contain" : "object-cover"),
        )}
        onLoadedMetadata={(e) => {
          onPrimaryLoadedMetadata(e.currentTarget.duration)
        }}
        onError={onPrimaryError}
        onPlay={onPrimaryPlay}
        onPause={onPrimaryPause}
        onEnded={onPrimaryEnded}
        onTimeUpdate={(e) => {
          const absSec = mapProxySecToSourceSec(
            primarySegmentMap,
            primaryOffsetSec,
            e.currentTarget.currentTime,
          )
          if (useCutSync) {
            onPrimaryTimeUpdate(primarySourceToOutput(resolvedPrimary, absSec).outTime)
          } else {
            onPrimaryTimeUpdate(absSec)
          }
        }}
      />
      {layeredFreeCrop && (
        <LayeredFreeCropCanvas
          video={primaryVideoRef}
          mediaSrc={primarySrc}
          layers={layeredFreeCrop.layers}
          targetWidth={panelMetrics.primaryWidth}
          targetHeight={panelMetrics.primaryHeight}
          sourceWidth={sourceDisplayWidth}
          sourceHeight={sourceDisplayHeight}
          onClick={onTogglePlay}
          ariaLabel={st.mainVideo}
          className="relative z-10 size-full object-contain"
        />
      )}
      </>}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-1.5 top-1.5 z-20 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-white"
      >
        {st.mainVideo} · {pct}%
      </span>
    </div>
  )

  const renderSecondaryPanel = (pct: number, stylePct: number, fit: SplitPanelFit) => {
    const waitFormatted =
      language === "id"
        ? syncBadge.waitRemainingSec.toFixed(1).replace(".", ",")
        : syncBadge.waitRemainingSec.toFixed(1)

    return (
      <div
        className="relative w-full overflow-hidden bg-zinc-950"
        style={{ height: `${stylePct}%` }}
      >
        {emptyPartActive ? (
          <div
            data-testid="split-preview-empty-part"
            onClick={onTogglePlay}
            className="flex size-full cursor-pointer items-center justify-center bg-black px-4 text-center text-[11px] text-white/60"
          >
            {t.editorSplitPartEmpty}
          </div>
        ) : isImageSecondary && secondaryUrl ? (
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
              alt={activeClip.label || st.image}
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
              data-clip-id={activeClip.id}
              src={secondaryUrl}
              playsInline
              preload="auto"
              onClick={onTogglePlay}
              onLoadedMetadata={(e) => {
                if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0) {
                  secondaryDurationsRef.current[activeClip.id] = e.currentTarget.duration
                }
              }}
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
              {secondaryRetryError ||
                resolveEditorSourcePrepError(
                  secondaryPrep,
                  sourceErrorMessages,
                  st.syncPreviewUnavailable,
                )}
            </p>
            {onRetrySecondary &&
              activeClip.kind === "url" &&
              secondaryPrep?.status !== "unavailable" && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="secondary"
                      aria-label={st.retry}
                      disabled={secondaryRetryPending}
                      onClick={() => onRetrySecondary(activeClip.id)}
                      className="size-11 sm:size-7"
                    >
                      <RotateCcw aria-hidden="true" className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{st.retry}</TooltipContent>
                </Tooltip>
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
          {renderSecondaryPanel(topPct, topStylePct, splitScreen.secondaryFit)}
          {renderPrimaryPanel(bottomPct, bottomStylePct, splitScreen.primaryFit)}
        </>
      ) : (
        <>
          {renderPrimaryPanel(topPct, topStylePct, splitScreen.primaryFit)}
          {renderSecondaryPanel(bottomPct, bottomStylePct, splitScreen.secondaryFit)}
        </>
      )}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 z-20 border-t border-white/35"
        style={{ top: `${topStylePct}%` }}
      />
    </div>
  )
}

function EditorThreePanelBanner({
  mediaId,
  alt,
  pct,
  stylePct,
  fit,
  frame,
  side,
}: {
  mediaId?: string
  alt: string
  pct: number
  stylePct: number
  fit: SplitPanelFit
  frame: ThreePanelFrame
  side: "top" | "bottom"
}) {
  const [imgSize, setImgSize] = useState<{ width: number; height: number } | null>(null)
  const src = mediaId ? apiUrl(`/media/${encodeURIComponent(mediaId)}/file`) : undefined
  const rect =
    imgSize && mediaId
      ? bannerImageRect(imgSize.width, imgSize.height, threePanelBannerSize(pct), fit, frame)
      : null

  return (
    <div
      data-testid={`editor-three-panel-banner-${side}`}
      className={cn(
        "relative w-full shrink-0 overflow-hidden bg-zinc-950",
        side === "top" ? "border-b border-white/15" : "border-t border-white/15",
      )}
      style={{ height: `${stylePct}%` }}
    >
      {src ? (
        <>
          {fit === "contain_blur" && (
            <img
              src={src}
              alt=""
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 size-full scale-110 object-cover opacity-55 blur-md"
            />
          )}
          <img
            src={src}
            alt={alt}
            onLoad={(e) => {
              const { naturalWidth, naturalHeight } = e.currentTarget
              if (naturalWidth > 0 && naturalHeight > 0) {
                setImgSize({ width: naturalWidth, height: naturalHeight })
              }
            }}
            style={
              rect
                ? {
                    left: `${rect.left}%`,
                    top: `${rect.top}%`,
                    width: `${rect.width}%`,
                    height: `${rect.height}%`,
                  }
                : undefined
            }
            className={
              rect
                ? "pointer-events-none absolute z-[1] max-h-none max-w-none"
                : fit === "contain_blur"
                  ? "pointer-events-none relative z-[1] size-full object-contain"
                  : "pointer-events-none size-full object-cover"
            }
          />
        </>
      ) : (
        <div className="flex size-full items-center justify-center text-[10px] font-mono text-white/50">
          {alt} · {pct}%
        </div>
      )}
    </div>
  )
}

/**
 * Live 3-panel Split Screen base preview for Clip Editor:
 * resolves timed splitParts(kind='banners') -> saved range panelImages -> global banners,
 * and swaps only the center primary video panel when layered Free Crop is active.
 */
export function EditorThreePanelPreview({
  primaryVideoRef,
  splitScreen,
  panelImages,
  splitParts,
  primarySegments,
  trimStartSec,
  trimEndSec,
  currentOutputTimeSec,
  primarySrc,
  primaryOffsetSec,
  primarySegmentMap,
  layeredFreeCrop,
  sourceDisplayWidth,
  sourceDisplayHeight,
  primaryPanel,
  onTogglePlay,
  onPrimaryLoadedMetadata,
  onPrimaryError,
  onPrimaryPlay,
  onPrimaryPause,
  onPrimaryEnded,
  onPrimaryTimeUpdate,
  className,
}: {
  primaryVideoRef: RefObject<HTMLVideoElement | null>
  splitScreen: SplitScreenConfig
  panelImages?: PublicThreePanelImages | null
  splitParts?: SplitPart[] | null
  primarySegments?: MediaCutSegment[]
  trimStartSec: number
  trimEndSec: number
  currentOutputTimeSec: number
  primarySrc?: string
  primaryOffsetSec: number
  primarySegmentMap?: readonly EditorSourceSegmentMap[] | null
  layeredFreeCrop?: LayeredFreeCrop | null
  sourceDisplayWidth?: number
  sourceDisplayHeight?: number
  primaryPanel?: ReactNode
  onTogglePlay: () => void
  onPrimaryLoadedMetadata: (duration: number) => void
  onPrimaryError?: () => void
  onPrimaryPlay: () => void
  onPrimaryPause: () => void
  onPrimaryEnded: () => void
  onPrimaryTimeUpdate: (timeSec: number) => void
  className?: string
}) {
  const st = useSplitText()
  const { topPct, middlePct, bottomPct } = resolveThreePanelPcts(splitScreen)
  const { topFit, centerFit, bottomFit } = resolveThreePanelFits(splitScreen)
  const frames = resolveThreePanelFrames(splitScreen)
  const metrics = splitScreenPanelMetrics(splitScreen)
  const resolvedPrimary = useMemo(
    () => resolvePrimarySegments(trimStartSec, trimEndSec, primarySegments),
    [trimStartSec, trimEndSec, primarySegments],
  )
  const useCutSync = Boolean(primarySegments && primarySegments.length > 0)

  const activePartBanners = useMemo(
    () => activeSplitPartBanners(splitParts, resolvedPrimary, currentOutputTimeSec),
    [splitParts, resolvedPrimary, currentOutputTimeSec],
  )

  const resolveBanner = (side: "top" | "bottom") => {
    const partBanner = activePartBanners?.[side]
    if (partBanner?.mediaId) return { mediaId: partBanner.mediaId, label: partBanner.label }
    const rangeBanner = panelImages?.[side]
    if (rangeBanner?.mediaId) return { mediaId: rangeBanner.mediaId, label: rangeBanner.label }
    const fallback = effectivePanelImage(splitScreen, side)
    return fallback ? { mediaId: fallback.mediaId, label: fallback.label } : null
  }

  const topBanner = resolveBanner("top")
  const bottomBanner = resolveBanner("bottom")

  return (
    <div
      data-testid="editor-three-panel-preview"
      className={cn(
        "absolute inset-0 flex flex-col overflow-hidden bg-black select-none",
        className,
      )}
    >
      <EditorThreePanelBanner
        mediaId={topBanner?.mediaId}
        alt={topBanner?.label || st.topImage}
        pct={topPct}
        stylePct={metrics.topStylePct}
        fit={topFit}
        frame={frames.top}
        side="top"
      />
      <div
        className="relative w-full shrink-0 overflow-hidden bg-black"
        style={{ height: `${metrics.middleStylePct}%` }}
      >
        {primaryPanel ?? <>
        {!layeredFreeCrop && centerFit === "contain_blur" && primarySrc && (
          <BlurredVideoBackdrop videoRef={primaryVideoRef} src={primarySrc} />
        )}
        <video
          ref={primaryVideoRef}
          src={primarySrc}
          playsInline
          preload="metadata"
          onClick={onTogglePlay}
          className={cn(
            layeredFreeCrop
              ? "pointer-events-none absolute inset-0 size-full opacity-0"
              : "relative z-10 size-full cursor-pointer",
            !layeredFreeCrop && (centerFit === "contain_blur" ? "object-contain" : "object-cover"),
          )}
          onLoadedMetadata={(e) => {
            onPrimaryLoadedMetadata(e.currentTarget.duration)
          }}
          onError={onPrimaryError}
          onPlay={onPrimaryPlay}
          onPause={onPrimaryPause}
          onEnded={onPrimaryEnded}
          onTimeUpdate={(e) => {
            const absSec = mapProxySecToSourceSec(
              primarySegmentMap,
              primaryOffsetSec,
              e.currentTarget.currentTime,
            )
            if (useCutSync) {
              onPrimaryTimeUpdate(primarySourceToOutput(resolvedPrimary, absSec).outTime)
            } else {
              onPrimaryTimeUpdate(absSec)
            }
          }}
        />
        {layeredFreeCrop && (
          <LayeredFreeCropCanvas
            video={primaryVideoRef}
            mediaSrc={primarySrc}
            layers={layeredFreeCrop.layers}
            targetWidth={metrics.primaryWidth}
            targetHeight={metrics.primaryHeight}
            sourceWidth={sourceDisplayWidth}
            sourceHeight={sourceDisplayHeight}
            onClick={onTogglePlay}
            ariaLabel={st.mainVideo}
            className="relative z-10 size-full object-contain"
          />
        )}
        </>}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 h-5 bg-gradient-to-b from-black/60 to-transparent"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-5 bg-gradient-to-t from-black/60 to-transparent"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-1.5 top-1.5 z-20 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-white"
        >
          {st.mainVideo} · {middlePct}%
        </span>
      </div>
      <EditorThreePanelBanner
        mediaId={bottomBanner?.mediaId}
        alt={bottomBanner?.label || st.bottomImage}
        pct={bottomPct}
        stylePct={metrics.bottomStylePct}
        fit={bottomFit}
        frame={frames.bottom}
        side="bottom"
      />
    </div>
  )
}
