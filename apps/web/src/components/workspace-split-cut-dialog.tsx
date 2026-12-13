import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { CircleAlert, LoaderCircle, RotateCcw, Scissors, Volume2, VolumeX } from "lucide-react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { EditorSplitPreview, triggerSplitSecondaryPlay } from "@/components/editor-split-preview"
import {
  EditorTimeline,
  type SplitCutTimelineProps,
  type SplitTrackId,
} from "@/components/editor-timeline"
import { useSplitText } from "@/components/media-source-picker"
import {
  SplitSegmentClipControl,
  SplitSyncOffsetControl,
} from "@/components/split-sync-offset-control"
import { Separator } from "@/components/ui/separator"
import { api } from "@/lib/api"
import { isValidClipSource } from "@/lib/review-image"
import type { SplitPart } from "@clipper/shared"
import {
  WORKSPACE_PREVIEW_SOURCE_PATH,
  canApplyWorkspaceSplitCut,
  editorRangeKey,
  firstSplitPreviewVideo,
  formatEditorSegmentsRangeKey,
  isRangeCoveredBySource,
  mapSourceSecToProxySec,
  originalPreviewReady,
  resolveEditorSourcePrepError,
  resolveWorkspaceSplitResetState,
  retainEditorSourcePreviews,
  sanitizeEditorPrimarySegments,
  sanitizeEditorSplitParts,
  sanitizeEditorSplitTimeline,
  secondaryRangeCovered,
  secondarySourceRangeKey,
  uncoveredSecondarySourceRanges,
  validTrim,
  workspacePreviewSpanCapSec,
  type ClipEditorSourceErrorCode,
  type EditorSourceErrorMessages,
  type EditorSourceFields,
  type SecondarySourceRangeParam,
  type Settings,
  type WorkspacePreviewSourceClipInput,
  type WorkspacePreviewSourceRequest,
  type WorkspacePreviewSourceResponse,
} from "@/lib/clip-editor"
import { apiUrl } from "@/lib/desktop"
import type { LayeredFreeCrop } from "@/lib/free-crop"
import { useT } from "@/lib/i18n"
import { useRuntime } from "@/lib/use-runtime"
import {
  deletePrimarySegment,
  deleteSecondarySegment,
  preserveSplitTimelineOnPrimaryEdit,
  primaryOutputDuration,
  primaryOutputToSource,
  primarySegmentDuration,
  remapSplitPartsAfterPrimaryEdit,
  resolveActiveSplitPartAtOutputTime,
  resolvePrimarySegments,
  resolveSecondarySegments,
  splitPrimaryAtOutputTime,
  splitSecondaryAtOutputTime,
} from "@/lib/split-cuts"
import {
  clampSplitSyncOffset,
  resolveSplitLoopSecondary,
  resolveSplitSyncOffset,
  type MediaCutSegment,
  type PrimaryMediaSource,
  type SplitScreenClipSource,
  type SplitScreenConfig,
  type SplitScreenSegment,
} from "@/lib/split-screen"

export type WorkspaceSplitCutResult = {
  start: number
  end: number
  primarySegments?: MediaCutSegment[]
  splitTimeline?: SplitScreenSegment[]
  splitParts?: SplitPart[]
  syncOffsetSec: number
  loopSecondary: boolean
}

export type WorkspaceSplitCutDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  primarySource: PrimaryMediaSource
  sourceUrl: string
  splitScreen: SplitScreenConfig
  freeCrop?: LayeredFreeCrop | null
  initialStart: number
  initialEnd: number
  initialPrimarySegments?: MediaCutSegment[]
  initialSplitTimeline?: SplitScreenSegment[]
  initialSplitParts?: SplitPart[]
  initialSyncOffsetSec?: number
  initialLoopSecondary?: boolean
  isolatedScope?: boolean
  readOnlyPrimary?: boolean
  multiRangeNote?: boolean
  onApply: (result: WorkspaceSplitCutResult) => void
}

type CutHistoryEntry = {
  start: number
  end: number
  primarySegments: MediaCutSegment[] | null | undefined
  splitTimeline: SplitScreenSegment[] | null | undefined
  splitParts?: SplitPart[]
}

type SecondaryPrepFailure = {
  range: SecondarySourceRangeParam
  errorCode?: ClipEditorSourceErrorCode
  error?: string
}

const MAX_CUT_HISTORY = 20

function hasPreparingSecondary(data?: WorkspacePreviewSourceResponse): boolean {
  return Object.values(data?.secondarySources ?? {}).some(
    (entry) => entry?.prep?.status === "preparing",
  )
}

function toPreviewClipInput(clip: SplitScreenClipSource): WorkspacePreviewSourceClipInput {
  return {
    id: clip.id,
    kind: clip.kind,
    ...(clip.mediaType ? { mediaType: clip.mediaType } : {}),
    ...(clip.url ? { url: clip.url } : {}),
    ...(clip.mediaId ? { mediaId: clip.mediaId } : {}),
    ...(clip.clipId ? { clipId: clip.clipId } : {}),
    ...(clip.startSec != null ? { startSec: clip.startSec } : {}),
    ...(clip.endSec != null ? { endSec: clip.endSec } : {}),
    ...(clip.durationSec != null ? { durationSec: clip.durationSec } : {}),
  }
}

export function countWorkspaceSplitEdits(
  primarySegments?: MediaCutSegment[] | null,
  splitTimeline?: SplitScreenSegment[] | null,
  splitParts?: SplitPart[] | null,
): number {
  let count = 0
  if (Array.isArray(primarySegments) && primarySegments.length > 1) {
    count += primarySegments.length - 1
  }
  if (Array.isArray(splitParts) && splitParts.length > 0) {
    for (const part of splitParts) {
      if (part.kind !== "broll") continue
      if (part.splitTimeline.length > 1) {
        count += part.splitTimeline.length - 1
      } else if (part.splitTimeline.length === 1) {
        const only = part.splitTimeline[0]
        if (only.sourceEndSec != null || (only.sourceStartSec ?? 0) > 0) {
          count += 1
        }
      }
    }
    return count
  }
  if (Array.isArray(splitTimeline) && splitTimeline.length > 0) {
    if (splitTimeline.length > 1) {
      count += splitTimeline.length - 1
    } else {
      const only = splitTimeline[0]
      if (only.sourceEndSec != null || (only.sourceStartSec ?? 0) > 0) {
        count += 1
      }
    }
  }
  return count
}

export function WorkspaceSplitCutDialog(props: WorkspaceSplitCutDialogProps) {
  const { open, onOpenChange } = props

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent
        desktopClassName="max-w-5xl w-[95vw] max-h-[90dvh] flex flex-col overflow-hidden p-0 gap-0"
        mobileClassName="h-[92dvh] max-h-[92dvh] flex flex-col overflow-hidden p-0"
      >
        {open && <WorkspaceSplitCutSession {...props} />}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

function WorkspaceSplitCutSession({
  onOpenChange,
  title,
  primarySource,
  sourceUrl,
  splitScreen,
  freeCrop,
  initialStart,
  initialEnd,
  initialPrimarySegments,
  initialSplitTimeline,
  initialSplitParts,
  initialSyncOffsetSec,
  initialLoopSecondary,
  isolatedScope = false,
  readOnlyPrimary = false,
  multiRangeNote = false,
  onApply,
}: WorkspaceSplitCutDialogProps) {
  const t = useT()
  const st = useSplitText()
  const { isDesktop } = useRuntime()
  const client = useQueryClient()

  const safeInitStart = Number.isFinite(initialStart) && initialStart >= 0 ? initialStart : 0
  const safeInitEnd =
    Number.isFinite(initialEnd) && initialEnd > safeInitStart ? initialEnd : safeInitStart + 10
  const openingState = useMemo(
    () =>
      resolveWorkspaceSplitResetState({
        initialStart: safeInitStart,
        initialEnd: safeInitEnd,
        initialPrimarySegments,
        initialSplitTimeline,
      }),
    [initialPrimarySegments, initialSplitTimeline, safeInitEnd, safeInitStart],
  )
  const openingResolvedPrimary = useMemo(
    () => resolvePrimarySegments(openingState.start, openingState.end, openingState.primarySegments),
    [openingState.end, openingState.primarySegments, openingState.start],
  )

  const [start, setStart] = useState(openingState.start)
  const [end, setEnd] = useState(openingState.end)
  const [primarySegments, setPrimarySegments] = useState<MediaCutSegment[] | null | undefined>(
    openingState.primarySegments,
  )
  const [splitTimeline, setSplitTimeline] = useState<SplitScreenSegment[] | null | undefined>(
    () => (initialSplitParts?.length ? undefined : openingState.splitTimeline),
  )
  const [splitParts, setSplitParts] = useState<SplitPart[] | undefined>(() =>
    initialSplitParts?.length ? initialSplitParts : undefined,
  )
  const [syncOffsetSec, setSyncOffsetSec] = useState(() =>
    initialSyncOffsetSec !== undefined
      ? clampSplitSyncOffset(initialSyncOffsetSec)
      : resolveSplitSyncOffset(splitScreen),
  )
  const [loopSecondary, setLoopSecondary] = useState(() =>
    initialLoopSecondary !== undefined
      ? Boolean(initialLoopSecondary)
      : resolveSplitLoopSecondary(splitScreen),
  )

  const [cursor, setCursor] = useState(0)
  const cursorRef = useRef(cursor)
  cursorRef.current = cursor
  const [duration, setDuration] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [selectedTrack, setSelectedTrack] = useState<SplitTrackId>(
    readOnlyPrimary ? "secondary" : "primary",
  )
  const [selectedSegmentIndex, setSelectedSegmentIndex] = useState(0)
  const [cutHistory, setCutHistory] = useState<CutHistoryEntry[]>([])

  const primaryVideoRef = useRef<HTMLVideoElement>(null)
  const secondaryVideoRef = useRef<HTMLVideoElement>(null)

  const validSecondaryClips = useMemo(
    () => splitScreen.clips.filter(isValidClipSource),
    [splitScreen.clips],
  )
  const loopActive = loopSecondary && validSecondaryClips.some((clip) => clip.mediaType !== "image")
  const effectiveSplitScreen = useMemo<SplitScreenConfig>(
    () => ({
      ...splitScreen,
      clips: validSecondaryClips,
      syncOffsetSec,
      ...(loopActive ? { loopSecondary: true } : { loopSecondary: undefined }),
    }),
    [loopActive, splitScreen, syncOffsetSec, validSecondaryClips],
  )
  const resolvedPrimarySegments = useMemo(
    () => resolvePrimarySegments(start, end, primarySegments),
    [start, end, primarySegments],
  )
  const totalOutDuration = useMemo(
    () => primaryOutputDuration(resolvedPrimarySegments),
    [resolvedPrimarySegments],
  )
  const activePartLookup = useMemo(
    () =>
      splitParts?.length
        ? resolveActiveSplitPartAtOutputTime(resolvedPrimarySegments, splitParts, cursor)
        : null,
    [cursor, resolvedPrimarySegments, splitParts],
  )
  const activeBrollPart =
    activePartLookup?.part.kind === "broll" ? activePartLookup.part : null
  const activePartSyncOffset = activeBrollPart
    ? clampSplitSyncOffset(activeBrollPart.syncOffsetSec)
    : syncOffsetSec
  const hasSecondaryVideo = validSecondaryClips.some((clip) => clip.mediaType !== "image")
  const activePartLoop = activeBrollPart
    ? Boolean(activeBrollPart.loopSecondary && hasSecondaryVideo)
    : loopActive
  const activeSecondaryDuration = activePartLookup
    ? activePartLookup.partDurationSec
    : totalOutDuration
  const activeSecondaryCursor = activePartLookup
    ? activePartLookup.partLocalTimeSec
    : cursor
  const resolvedSecondarySegments = useMemo(() => {
    if (splitParts?.length) {
      if (!activeBrollPart) return []
      return resolveSecondarySegments(
        activeBrollPart.splitTimeline,
        validSecondaryClips,
        activeSecondaryDuration,
        { loopSecondary: activePartLoop },
      )
    }
    return resolveSecondarySegments(splitTimeline, validSecondaryClips, totalOutDuration, {
      loopSecondary: loopActive,
    })
  }, [
    activeBrollPart,
    activePartLoop,
    activeSecondaryDuration,
    loopActive,
    splitParts,
    splitTimeline,
    totalOutDuration,
    validSecondaryClips,
  ])
  const firstVideo = useMemo(
    () => firstSplitPreviewVideo(validSecondaryClips, resolvedSecondarySegments),
    [validSecondaryClips, resolvedSecondarySegments],
  )
  const firstVideoClip = firstVideo?.clip ?? null
  const secondarySegmentStartSec = firstVideo?.sourceStartSec ?? 0
  const activeSecondaryClip = firstVideoClip ?? validSecondaryClips[0] ?? null

  const normalizedPrimary = useMemo<NonNullable<WorkspacePreviewSourceRequest["primarySource"]>>(() => {
    if (primarySource.kind === "upload") {
      return {
        kind: "upload",
        mediaId: primarySource.mediaId,
        durationSec: primarySource.durationSec ?? null,
      }
    }
    if (primarySource.kind === "clip") {
      return {
        kind: "clip",
        clipId: primarySource.clipId,
        durationSec: primarySource.durationSec ?? null,
      }
    }
    return {
      kind: "url",
      url: primarySource.url?.trim() || sourceUrl.trim(),
      durationSec: primarySource.durationSec ?? null,
    }
  }, [primarySource, sourceUrl])

  const previewSecondaryClips = useMemo(
    () => validSecondaryClips.map(toPreviewClipInput),
    [validSecondaryClips],
  )

  const [committedSourceRange, setCommittedSourceRange] = useState(() => ({
    start: safeInitStart,
    end: safeInitEnd,
    segments: openingResolvedPrimary,
  }))
  const [secondaryQueue, setSecondaryQueue] = useState<SecondarySourceRangeParam[]>([])
  const [lastSecondaryRange, setLastSecondaryRange] = useState<SecondarySourceRangeParam | null>(null)
  const [secondaryFailures, setSecondaryFailures] = useState<Record<string, SecondaryPrepFailure>>({})
  const pendingSecondaryRange = secondaryQueue[0]
  const committedSecondaryRange = pendingSecondaryRange ?? lastSecondaryRange
  const committedRangeKey = useMemo(
    () =>
      committedSourceRange.segments.length > 1
        ? formatEditorSegmentsRangeKey(committedSourceRange.segments)
        : editorRangeKey(committedSourceRange.start, committedSourceRange.end),
    [committedSourceRange.end, committedSourceRange.segments, committedSourceRange.start],
  )

  const primaryKey = `${normalizedPrimary.kind}:${normalizedPrimary.url ?? normalizedPrimary.mediaId ?? normalizedPrimary.clipId ?? ""}`
  const clipsKey = useMemo(
    () =>
      previewSecondaryClips
        .map((c) => `${c.id}:${c.kind}:${c.url ?? c.mediaId ?? c.clipId ?? ""}:${c.startSec ?? ""}:${c.endSec ?? ""}`)
        .join("|"),
    [previewSecondaryClips],
  )

  const buildRequestBody = useCallback(
    (overrides?: Partial<WorkspacePreviewSourceRequest>): WorkspacePreviewSourceRequest => ({
      primarySource: normalizedPrimary,
      start: committedSourceRange.start,
      end: committedSourceRange.end,
      ...(committedSourceRange.segments.length > 1
        ? { primarySegments: committedSourceRange.segments }
        : {}),
      secondaryClips: previewSecondaryClips,
      syncOffsetSec: activePartSyncOffset,
      ...(splitParts?.length
        ? { splitParts }
        : resolvedSecondarySegments.length
          ? { splitTimeline: resolvedSecondarySegments }
          : {}),
      ...(committedSecondaryRange ? { secondaryRange: committedSecondaryRange } : {}),
      ...overrides,
    }),
    [
      activePartSyncOffset,
      committedSecondaryRange,
      committedSourceRange.end,
      committedSourceRange.segments,
      committedSourceRange.start,
      normalizedPrimary,
      previewSecondaryClips,
      resolvedSecondarySegments,
      splitParts,
    ],
  )

  const previewQueryKey = useMemo(
    () => [
      "workspace-preview-source",
      primaryKey,
      committedRangeKey,
      secondarySourceRangeKey(committedSecondaryRange),
      clipsKey,
    ],
    [primaryKey, committedRangeKey, committedSecondaryRange, clipsKey],
  )

  const previewQuery = useQuery({
    queryKey: previewQueryKey,
    queryFn: ({ signal }) =>
      api<WorkspacePreviewSourceResponse>(WORKSPACE_PREVIEW_SOURCE_PATH, {
        method: "POST",
        body: JSON.stringify(buildRequestBody()),
        signal,
      }),
    enabled: validTrim(committedSourceRange.start, committedSourceRange.end),
    staleTime: 30_000,
    retry: false,
    placeholderData: (prev) => prev,
    refetchInterval: (state) =>
      state.state.data?.sourcePrep?.status === "preparing" ||
      hasPreparingSecondary(state.state.data)
        ? 2000
        : false,
  })

  const latestSourceFields = useMemo<EditorSourceFields>(
    () => previewQuery.data ?? { sourceUrl: null },
    [previewQuery.data],
  )
  const [retainedSources, setRetainedSources] = useState<EditorSourceFields>({ sourceUrl: null })
  const requestedSecondaryId = committedSecondaryRange?.clipId
  useEffect(() => {
    if (!previewQuery.isPlaceholderData && previewQuery.data) {
      setRetainedSources((previous) =>
        retainEditorSourcePreviews(previous, previewQuery.data, requestedSecondaryId),
      )
    }
  }, [previewQuery.data, previewQuery.isPlaceholderData, requestedSecondaryId])

  const sourceFields = useMemo(
    () =>
      previewQuery.isPlaceholderData
        ? retainedSources
        : retainEditorSourcePreviews(retainedSources, latestSourceFields, requestedSecondaryId),
    [latestSourceFields, previewQuery.isPlaceholderData, requestedSecondaryId, retainedSources],
  )
  const sourcePrep = latestSourceFields.sourcePrep
  const offset = sourceFields.sourceTimelineOffset ?? 0
  const primarySegmentMap = sourceFields.sourceSegmentMap ?? null
  const previewReady = originalPreviewReady({
    sourceUrl: sourceFields.sourceUrl,
    sourcePrep: sourceFields.sourcePrep,
    sourceSegmentMap: primarySegmentMap,
    trimStart: committedSourceRange.start,
    trimEnd: committedSourceRange.end,
    segments: committedSourceRange.segments,
    offset,
    duration,
    sourceDurationSec: normalizedPrimary.durationSec,
  })
  const hasPlayableSource =
    Boolean(sourceFields.sourceUrl) &&
    sourceFields.sourcePrep?.status !== "failed" &&
    sourceFields.sourcePrep?.status !== "unavailable"
  const primaryBlocked = !previewReady && !hasPlayableSource
  const primarySrc =
    previewReady || hasPlayableSource ? apiUrl(sourceFields.sourceUrl!) : undefined
  const isExpandingSource =
    hasPlayableSource &&
    (previewQuery.isPlaceholderData ||
      sourcePrep?.status === "preparing" ||
      hasPreparingSecondary(previewQuery.data))

  const mergedSecondarySources = sourceFields.secondarySources ?? {}
  const secondarySource = activeSecondaryClip
    ? (mergedSecondarySources[activeSecondaryClip.id] ?? null)
    : null

  useEffect(() => {
    if (!pendingSecondaryRange || previewQuery.isPlaceholderData || previewQuery.isFetching) return
    const { clipId } = pendingSecondaryRange
    const prep = previewQuery.data?.secondarySources?.[clipId]?.prep
    if (prep?.status === "preparing" || (!previewQuery.data && !previewQuery.isError)) return
    setSecondaryFailures((previous) => {
      const next = { ...previous }
      if (prep?.status === "ready" && !previewQuery.isError) {
        delete next[clipId]
      } else {
        next[clipId] = {
          range: pendingSecondaryRange,
          errorCode: prep?.errorCode,
          error: prep?.error ?? previewQuery.error?.message,
        }
      }
      return next
    })
    setLastSecondaryRange(pendingSecondaryRange)
    setSecondaryQueue((queue) =>
      queue[0] === pendingSecondaryRange
        ? queue
            .slice(1)
            .filter((range) => !secondaryRangeCovered(range, mergedSecondarySources[range.clipId]))
        : queue,
    )
  }, [
    mergedSecondarySources,
    pendingSecondaryRange,
    previewQuery.data,
    previewQuery.error,
    previewQuery.isError,
    previewQuery.isFetching,
    previewQuery.isPlaceholderData,
  ])

  const failedSecondaryExpansion = Object.values(secondaryFailures).find(
    ({ range }) => !secondaryQueue.some((pending) => pending.clipId === range.clipId),
  )

  const retryPrimaryMutation = useMutation({
    mutationFn: () =>
      api<WorkspacePreviewSourceResponse>(WORKSPACE_PREVIEW_SOURCE_PATH, {
        method: "POST",
        body: JSON.stringify(buildRequestBody({ retry: true })),
      }),
    onSuccess: (response) => {
      client.setQueryData(previewQueryKey, response)
      void previewQuery.refetch()
    },
  })

  const retrySecondaryMutation = useMutation({
    mutationFn: async (secondaryClipId: string) => {
      const range =
        secondaryFailures[secondaryClipId]?.range ??
        (committedSecondaryRange?.clipId === secondaryClipId ? committedSecondaryRange : null)
      const response = await api<WorkspacePreviewSourceResponse>(WORKSPACE_PREVIEW_SOURCE_PATH, {
        method: "POST",
        body: JSON.stringify(
          buildRequestBody({
            ...(range ? { secondaryRange: range } : {}),
            retrySecondaryClipId: secondaryClipId,
          }),
        ),
      })
      return { range, response }
    },
    onSuccess: ({ range, response }) => {
      if (!range) {
        client.setQueryData(previewQueryKey, response)
        void previewQuery.refetch()
        return
      }
      setSecondaryQueue((queue) => [
        range,
        ...queue.filter((pending) => pending.clipId !== range.clipId),
      ])
      if (secondarySourceRangeKey(range) === secondarySourceRangeKey(committedSecondaryRange)) {
        client.setQueryData(previewQueryKey, response)
        void previewQuery.refetch()
      }
    },
  })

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

  const commitSourceRange = useCallback(
    (nextStart: number, nextEnd: number, nextSegments?: MediaCutSegment[] | null) => {
      if (normalizedPrimary.kind !== "url") return
      if (!validTrim(nextStart, nextEnd)) return
      const resolvedNext = resolvePrimarySegments(nextStart, nextEnd, nextSegments)
      if (
        isRangeCoveredBySource({
          sourceUrl: sourceFields.sourceUrl,
          sourcePrep: sourceFields.sourcePrep,
          sourceSegmentMap: primarySegmentMap,
          offset,
          duration,
          trimStart: nextStart,
          trimEnd: nextEnd,
          segments: resolvedNext,
          sourceDurationSec: normalizedPrimary.durationSec,
        })
      ) {
        return
      }
      retryPrimaryMutation.reset()
      setCommittedSourceRange((prev) => {
        const prevKey =
          prev.segments.length > 1
            ? formatEditorSegmentsRangeKey(prev.segments)
            : editorRangeKey(prev.start, prev.end)
        const nextKey =
          resolvedNext.length > 1
            ? formatEditorSegmentsRangeKey(resolvedNext)
            : editorRangeKey(nextStart, nextEnd)
        return prevKey === nextKey
          ? prev
          : { start: nextStart, end: nextEnd, segments: resolvedNext }
      })
    },
    [
      duration,
      normalizedPrimary.durationSec,
      normalizedPrimary.kind,
      offset,
      primarySegmentMap,
      retryPrimaryMutation,
      sourceFields.sourcePrep,
      sourceFields.sourceUrl,
    ],
  )

  const commitSecondaryCoverage = useCallback(
    (segments: SplitScreenSegment[], outputDuration = totalOutDuration) => {
      const ranges = uncoveredSecondarySourceRanges(
        segments,
        validSecondaryClips,
        outputDuration,
        mergedSecondarySources,
        { syncOffsetSec, loopSecondary: loopActive },
      )
      const failed = (range: SecondarySourceRangeParam) =>
        secondarySourceRangeKey(secondaryFailures[range.clipId]?.range) ===
        secondarySourceRangeKey(range)
      setSecondaryFailures(
        Object.fromEntries(
          ranges.filter(failed).map(({ clipId }) => [clipId, secondaryFailures[clipId]]),
        ),
      )
      setSecondaryQueue(ranges.filter((range) => !failed(range)))
    },
    [loopActive, mergedSecondarySources, secondaryFailures, syncOffsetSec, totalOutDuration, validSecondaryClips],
  )

  const seek = useCallback(
    (targetSec: number) => {
      const clampedOut = Math.max(0, Math.min(totalOutDuration, targetSec))
      const mapped = primaryOutputToSource(resolvedPrimarySegments, clampedOut)
      if (primaryVideoRef.current) {
        primaryVideoRef.current.currentTime = Math.max(
          0,
          mapSourceSecToProxySec(primarySegmentMap, offset, mapped.sourceTime),
        )
      }
      setCursor(clampedOut)
    },
    [offset, primarySegmentMap, resolvedPrimarySegments, totalOutDuration],
  )

  const togglePlay = useCallback(() => {
    const media = primaryVideoRef.current
    if (!media) return
    if (media.paused || media.ended) {
      if (cursorRef.current >= totalOutDuration - 0.05) {
        seek(0)
      }
      void media.play().catch(() => {})
      if (firstVideoClip) {
        triggerSplitSecondaryPlay({
          primary: media,
          secondary: secondaryVideoRef.current,
          trimStartSec: start,
          trimEndSec: end,
          primaryOffsetSec: offset,
          primarySegmentMap,
          secondaryKind: firstVideoClip.kind,
          secondaryStartSec: firstVideoClip.startSec,
          secondarySegmentStartSec,
          secondaryEndSec: firstVideoClip.endSec,
          secondaryTimelineOffset: secondarySource?.timelineOffset,
          secondaryDurationSec: firstVideoClip.durationSec,
          syncOffsetSec,
          secondaryVolume: splitScreen.secondaryVolume,
          muted,
          primarySegments: resolvedPrimarySegments,
          secondarySegments: resolvedSecondarySegments,
          allClips: validSecondaryClips,
          secondarySources: mergedSecondarySources,
        })
      }
    } else {
      media.pause()
      secondaryVideoRef.current?.pause()
    }
  }, [
    end,
    firstVideoClip,
    mergedSecondarySources,
    muted,
    offset,
    resolvedPrimarySegments,
    resolvedSecondarySegments,
    secondarySegmentStartSec,
    secondarySource?.timelineOffset,
    seek,
    splitScreen.secondaryVolume,
    start,
    syncOffsetSec,
    totalOutDuration,
    validSecondaryClips,
  ])

  useEffect(() => {
    if (primaryVideoRef.current) {
      primaryVideoRef.current.muted = muted
    }
  }, [muted, primarySrc])

  const stepPlayhead = useCallback(
    (delta: number) => {
      const next = Math.max(0, Math.min(totalOutDuration, cursorRef.current + delta))
      seek(Math.round(next * 10) / 10)
    },
    [seek, totalOutDuration],
  )

  const pushCutHistory = useCallback(() => {
    setCutHistory((prev) => [
      ...prev.slice(-(MAX_CUT_HISTORY - 1)),
      { start, end, primarySegments, splitTimeline, splitParts },
    ])
  }, [end, primarySegments, splitParts, splitTimeline, start])

  const applyPrimarySegments = useCallback(
    (next: { segments: MediaCutSegment[]; start: number; end: number }, commit: boolean) => {
      if (readOnlyPrimary) return
      const outputDuration = primaryOutputDuration(next.segments)
      if (splitParts?.length) {
        const remapped = remapSplitPartsAfterPrimaryEdit({
          previousPrimarySegments: resolvedPrimarySegments,
          nextPrimarySegments: next.segments,
          previousSplitParts: splitParts,
          clips: validSecondaryClips,
        })
        setStart(next.start)
        setEnd(next.end)
        setPrimarySegments(next.segments.length === 1 ? undefined : next.segments)
        if (remapped.splitParts.length > 0) {
          setSplitParts(remapped.splitParts)
        }
        if (commit) {
          commitSourceRange(next.start, next.end, next.segments)
        }
        return
      }
      const nextSplitTimeline = preserveSplitTimelineOnPrimaryEdit({
        rawSplitTimeline: splitTimeline,
        resolvedSecondary: resolvedSecondarySegments,
        clips: validSecondaryClips,
        prevDurationSec: totalOutDuration,
        nextDurationSec: outputDuration,
        loopSecondary: loopActive,
        syncOffsetSec,
      })
      setStart(next.start)
      setEnd(next.end)
      setPrimarySegments(next.segments.length === 1 ? undefined : next.segments)
      if (nextSplitTimeline !== splitTimeline) {
        setSplitTimeline(nextSplitTimeline ?? undefined)
      }
      if (commit) {
        commitSourceRange(next.start, next.end, next.segments)
        commitSecondaryCoverage(
          resolveSecondarySegments(nextSplitTimeline, validSecondaryClips, outputDuration, {
            loopSecondary: loopActive,
          }),
          outputDuration,
        )
      }
    },
    [
      commitSecondaryCoverage,
      commitSourceRange,
      loopActive,
      readOnlyPrimary,
      resolvedPrimarySegments,
      resolvedSecondarySegments,
      splitParts,
      splitTimeline,
      syncOffsetSec,
      totalOutDuration,
      validSecondaryClips,
    ],
  )

  const applySecondarySegments = useCallback(
    (next: SplitScreenSegment[], commit: boolean) => {
      if (splitParts?.length && activePartLookup && activePartLookup.part.kind === "broll") {
        const nextParts: SplitPart[] = splitParts.map((part, idx) =>
          idx === activePartLookup.partIndex && part.kind === "broll"
            ? { ...part, splitTimeline: next }
            : part,
        )
        setSplitParts(nextParts)
        setSplitTimeline(undefined)
        if (commit) {
          commitSecondaryCoverage(next, activePartLookup.partDurationSec)
        }
        return
      }
      setSplitTimeline(next)
      if (commit) {
        commitSecondaryCoverage(next)
      }
    },
    [activePartLookup, commitSecondaryCoverage, splitParts],
  )

  const canSplitAtPlayhead = useMemo(() => {
    if (selectedTrack === "primary") {
      if (readOnlyPrimary) return false
      return splitPrimaryAtOutputTime(resolvedPrimarySegments, cursor) !== null
    }
    return (
      splitSecondaryAtOutputTime(
        resolvedSecondarySegments,
        activeSecondaryCursor,
        activePartSyncOffset,
      ) !== null
    )
  }, [
    activePartSyncOffset,
    activeSecondaryCursor,
    cursor,
    readOnlyPrimary,
    resolvedPrimarySegments,
    resolvedSecondarySegments,
    selectedTrack,
  ])

  const canDeleteSelected =
    selectedTrack === "primary"
      ? !readOnlyPrimary && resolvedPrimarySegments.length > 1
      : resolvedSecondarySegments.length > 1

  const hasCuts = useMemo(() => {
    const primaryMatchesOpening =
      resolvedPrimarySegments.length === openingResolvedPrimary.length &&
      resolvedPrimarySegments.every(
        (seg, idx) =>
          Math.abs(seg.startSec - openingResolvedPrimary[idx].startSec) <= 0.001 &&
          Math.abs(seg.endSec - openingResolvedPrimary[idx].endSec) <= 0.001,
      )
    const timelineMatchesOpening =
      JSON.stringify(splitTimeline ?? null) ===
        JSON.stringify((initialSplitParts?.length ? undefined : openingState.splitTimeline) ?? null) &&
      JSON.stringify(splitParts ?? null) === JSON.stringify(initialSplitParts ?? null)
    return !primaryMatchesOpening || !timelineMatchesOpening
  }, [
    initialSplitParts,
    openingResolvedPrimary,
    openingState.splitTimeline,
    resolvedPrimarySegments,
    splitParts,
    splitTimeline,
  ])

  const handleSplitAtPlayhead = useCallback(() => {
    if (selectedTrack === "primary") {
      if (readOnlyPrimary) return
      const next = splitPrimaryAtOutputTime(resolvedPrimarySegments, cursorRef.current)
      if (!next) return
      pushCutHistory()
      applyPrimarySegments(
        { segments: next, start: next[0].startSec, end: next[next.length - 1].endSec },
        false,
      )
      return
    }
    const splitCursor = activePartLookup ? activePartLookup.partLocalTimeSec : cursorRef.current
    const next = splitSecondaryAtOutputTime(
      resolvedSecondarySegments,
      splitCursor,
      activePartSyncOffset,
    )
    if (!next) return
    pushCutHistory()
    applySecondarySegments(next, false)
  }, [
    activePartLookup,
    activePartSyncOffset,
    applyPrimarySegments,
    applySecondarySegments,
    pushCutHistory,
    readOnlyPrimary,
    resolvedPrimarySegments,
    resolvedSecondarySegments,
    selectedTrack,
  ])

  const handleDeleteSelected = useCallback(() => {
    if (selectedTrack === "primary") {
      if (readOnlyPrimary) return
      const res = deletePrimarySegment(resolvedPrimarySegments, selectedSegmentIndex)
      if (!res) return
      pushCutHistory()
      applyPrimarySegments(res, true)
      setSelectedSegmentIndex(Math.min(selectedSegmentIndex, res.segments.length - 1))
      const nextDur = primaryOutputDuration(res.segments)
      if (cursorRef.current > nextDur) seek(nextDur)
      return
    }
    const next = deleteSecondarySegment(
      resolvedSecondarySegments,
      selectedSegmentIndex,
      activeSecondaryDuration,
      true,
    )
    if (!next) return
    pushCutHistory()
    applySecondarySegments(next, true)
    setSelectedSegmentIndex(Math.min(selectedSegmentIndex, next.length - 1))
  }, [
    activeSecondaryDuration,
    applyPrimarySegments,
    applySecondarySegments,
    pushCutHistory,
    readOnlyPrimary,
    resolvedPrimarySegments,
    resolvedSecondarySegments,
    seek,
    selectedSegmentIndex,
    selectedTrack,
  ])

  const handleUndoCut = useCallback(() => {
    if (cutHistory.length === 0) return
    const prevEntry = cutHistory[cutHistory.length - 1]
    setCutHistory((list) => list.slice(0, -1))
    setStart(prevEntry.start)
    setEnd(prevEntry.end)
    setPrimarySegments(prevEntry.primarySegments)
    setSplitTimeline(prevEntry.splitTimeline)
    setSplitParts(prevEntry.splitParts)
    commitSourceRange(prevEntry.start, prevEntry.end, prevEntry.primarySegments)
    if (Array.isArray(prevEntry.splitTimeline)) {
      commitSecondaryCoverage(prevEntry.splitTimeline)
    }
    setSelectedSegmentIndex(0)
  }, [commitSecondaryCoverage, commitSourceRange, cutHistory])

  const activeSecondarySegmentIndex = useMemo(() => {
    if (resolvedSecondarySegments.length === 0) return -1
    if (selectedTrack === "secondary") {
      return Math.min(Math.max(0, selectedSegmentIndex), resolvedSecondarySegments.length - 1)
    }
    const trackTime = Math.max(0, activeSecondaryCursor - activePartSyncOffset)
    const covering = resolvedSecondarySegments.findIndex(
      (seg) => trackTime >= seg.atStart && trackTime <= seg.atEnd,
    )
    return covering >= 0 ? covering : 0
  }, [
    activePartSyncOffset,
    activeSecondaryCursor,
    resolvedSecondarySegments,
    selectedSegmentIndex,
    selectedTrack,
  ])

  const activeSecondarySegment =
    activeSecondarySegmentIndex >= 0
      ? resolvedSecondarySegments[activeSecondarySegmentIndex]
      : null

  const handleChangeSecondarySegmentClip = useCallback(
    (nextClipId: string) => {
      if (activeSecondarySegmentIndex < 0) return
      const current = resolvedSecondarySegments[activeSecondarySegmentIndex]
      if (!current || current.clipId === nextClipId) return
      pushCutHistory()
      const next = resolvedSecondarySegments.map((seg, idx) => {
        if (idx !== activeSecondarySegmentIndex) return seg
        const { sourceEndSec: _prevEnd, ...rest } = seg
        return { ...rest, clipId: nextClipId, sourceStartSec: 0 }
      })
      setSelectedTrack("secondary")
      setSelectedSegmentIndex(activeSecondarySegmentIndex)
      applySecondarySegments(next, true)
    },
    [activeSecondarySegmentIndex, applySecondarySegments, pushCutHistory, resolvedSecondarySegments],
  )

  const handleResetCuts = useCallback(() => {
    pushCutHistory()
    setStart(openingState.start)
    setEnd(openingState.end)
    setPrimarySegments(openingState.primarySegments)
    setSplitTimeline(initialSplitParts?.length ? undefined : openingState.splitTimeline)
    setSplitParts(initialSplitParts?.length ? initialSplitParts : undefined)
    if (isolatedScope) {
      setSyncOffsetSec(
        initialSyncOffsetSec !== undefined
          ? clampSplitSyncOffset(initialSyncOffsetSec)
          : resolveSplitSyncOffset(splitScreen),
      )
      setLoopSecondary(
        initialLoopSecondary !== undefined
          ? Boolean(initialLoopSecondary)
          : resolveSplitLoopSecondary(splitScreen),
      )
    }
    setSelectedSegmentIndex(0)
    setSecondaryQueue([])
    setLastSecondaryRange(null)
    setSecondaryFailures({})
    commitSourceRange(openingState.start, openingState.end, openingState.primarySegments)
    if (openingState.splitTimeline?.length) {
      commitSecondaryCoverage(
        openingState.splitTimeline,
        primaryOutputDuration(openingResolvedPrimary),
      )
    }
    seek(0)
  }, [
    commitSecondaryCoverage,
    commitSourceRange,
    openingResolvedPrimary,
    openingState.end,
    openingState.primarySegments,
    openingState.splitTimeline,
    openingState.start,
    pushCutHistory,
    seek,
  ])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable ||
          Boolean(target.closest("[role='combobox'], [role='listbox'], [role='option']")))
      ) {
        return
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "z"
      ) {
        if (cutHistory.length > 0) {
          event.preventDefault()
          handleUndoCut()
        }
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.code === "Space") {
        if (
          target?.closest(
            "button, a, [role='button'], [role='tab'], [role='switch'], [role='slider']",
          )
        ) {
          return
        }
        event.preventDefault()
        togglePlay()
      } else if (event.key === "s" || event.key === "S") {
        event.preventDefault()
        handleSplitAtPlayhead()
      } else if (event.key === "ArrowLeft") {
        event.preventDefault()
        stepPlayhead(event.shiftKey ? -2 : -0.5)
      } else if (event.key === "ArrowRight") {
        event.preventDefault()
        stepPlayhead(event.shiftKey ? 2 : 0.5)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [cutHistory.length, handleSplitAtPlayhead, handleUndoCut, stepPlayhead, togglePlay])

  const maxPrimarySourceSec = useMemo(() => {
    const metaDur = normalizedPrimary.durationSec
    return typeof metaDur === "number" && Number.isFinite(metaDur) && metaDur > 0
      ? metaDur
      : undefined
  }, [normalizedPrimary.durationSec])

  const maxSecondaryDurationByClipId = useMemo(() => {
    const map: Record<string, number> = {}
    for (const c of validSecondaryClips) {
      const startSec =
        typeof c.startSec === "number" && Number.isFinite(c.startSec) ? Math.max(0, c.startSec) : 0
      if (typeof c.endSec === "number" && Number.isFinite(c.endSec) && c.endSec > startSec) {
        map[c.id] = Math.round((c.endSec - startSec) * 1000) / 1000
      } else if (
        typeof c.durationSec === "number" &&
        Number.isFinite(c.durationSec) &&
        c.durationSec > 0
      ) {
        map[c.id] = c.durationSec
      }
    }
    return map
  }, [validSecondaryClips])

  const timelineSettings = useMemo<Settings>(
    () => ({
      start,
      end,
      hookText: null,
      hookBanner: false,
      captions: false,
      facecam: false,
      facecamLayout: null,
      outro: null,
      splitScreen: effectiveSplitScreen,
      primarySegments,
      splitTimeline,
    }),
    [effectiveSplitScreen, end, primarySegments, splitTimeline, start],
  )

  const splitCutTimelineProps = useMemo<SplitCutTimelineProps>(
    () => ({
      swap: splitScreen.swap,
      syncOffsetSec: activePartSyncOffset,
      loopSecondary: activePartLoop,
      primarySegments: resolvedPrimarySegments,
      secondarySegments: resolvedSecondarySegments,
      totalOutDuration,
      maxPrimarySourceSec,
      maxSecondaryDurationByClipId,
      selectedTrack,
      selectedSegmentIndex,
      canSplit: canSplitAtPlayhead,
      canDelete: canDeleteSelected,
      canUndo: cutHistory.length > 0,
      hasCuts,
      onSelectSegment: (track, index) => {
        if (readOnlyPrimary && track === "primary") return
        setSelectedTrack(track)
        setSelectedSegmentIndex(index)
      },
      onSplitAtPlayhead: handleSplitAtPlayhead,
      onDeleteSelected: handleDeleteSelected,
      onUndo: handleUndoCut,
      onResetCuts: handleResetCuts,
      onBeginTrackEdit: pushCutHistory,
      onChangePrimarySegments: (res) => applyPrimarySegments(res, false),
      onCommitPrimarySegments: (res) => applyPrimarySegments(res, true),
      onChangeSecondarySegments: (next) => applySecondarySegments(next, false),
      onCommitSecondarySegments: (next) => applySecondarySegments(next, true),
    }),
    [
      activePartLoop,
      activePartSyncOffset,
      applyPrimarySegments,
      applySecondarySegments,
      canDeleteSelected,
      canSplitAtPlayhead,
      cutHistory.length,
      handleDeleteSelected,
      handleResetCuts,
      handleSplitAtPlayhead,
      handleUndoCut,
      hasCuts,
      maxPrimarySourceSec,
      maxSecondaryDurationByClipId,
      pushCutHistory,
      readOnlyPrimary,
      resolvedPrimarySegments,
      resolvedSecondarySegments,
      selectedSegmentIndex,
      selectedTrack,
      splitScreen.swap,
      totalOutDuration,
    ],
  )

  const applyGate = useMemo(
    () =>
      canApplyWorkspaceSplitCut({
        sourceKind: normalizedPrimary.kind,
        start,
        end,
        primarySegments: resolvedPrimarySegments,
        sourceUrl: sourceFields.sourceUrl,
        sourcePrep: sourceFields.sourcePrep,
        sourceSegmentMap: primarySegmentMap,
        offset,
        duration,
        sourceDurationSec: maxPrimarySourceSec,
        isDesktop,
      }),
    [
      duration,
      end,
      isDesktop,
      maxPrimarySourceSec,
      normalizedPrimary.kind,
      offset,
      resolvedPrimarySegments,
      sourceFields.sourcePrep,
      sourceFields.sourceUrl,
      start,
    ],
  )
  const canApply = applyGate.ok
  const applyBlockMessage = useMemo(() => {
    if (applyGate.ok || applyGate.reason === "invalid_trim") return ""
    if (applyGate.reason === "span_exceeded") {
      const minutes = String(Math.round(workspacePreviewSpanCapSec(isDesktop) / 60))
      return resolvedPrimarySegments.length > 1
        ? t.workspaceSplitCutSpanExceeded
            .replace("{n}", String(resolvedPrimarySegments.length))
            .replace("{minutes}", minutes)
        : t.workspaceSplitCutSpanExceededSingle.replace("{minutes}", minutes)
    }
    return t.workspaceSplitCutSourceIncomplete
  }, [
    applyGate.ok,
    applyGate.reason,
    isDesktop,
    resolvedPrimarySegments.length,
    t.workspaceSplitCutSourceIncomplete,
    t.workspaceSplitCutSpanExceeded,
    t.workspaceSplitCutSpanExceededSingle,
  ])
  const handleApply = () => {
    if (!canApply) return
    const cleanPrimary = sanitizeEditorPrimarySegments(primarySegments, start, end)
    const cleanParts = splitParts?.length
      ? sanitizeEditorSplitParts(splitParts, effectiveSplitScreen)
      : undefined
    const cleanTimeline = cleanParts?.length ? undefined : sanitizeEditorSplitTimeline(splitTimeline)
    const outStart =
      Array.isArray(cleanPrimary) && cleanPrimary.length > 0 ? cleanPrimary[0].startSec : start
    const outEnd =
      Array.isArray(cleanPrimary) && cleanPrimary.length > 0
        ? cleanPrimary[cleanPrimary.length - 1].endSec
        : end
    onApply({
      start: outStart,
      end: outEnd,
      primarySegments: cleanPrimary ?? undefined,
      splitTimeline: cleanTimeline ?? undefined,
      splitParts: cleanParts ?? undefined,
      syncOffsetSec: clampSplitSyncOffset(syncOffsetSec),
      loopSecondary: loopActive,
    })
    onOpenChange(false)
  }

  return (
    <>
      <ResponsiveDialogHeader className="border-b border-border bg-card px-4 py-3 text-left sm:px-5">
        <div className="flex items-center gap-2 pr-8">
          <Scissors aria-hidden="true" className="size-4 shrink-0 text-[#087f68] dark:text-[#5CE1C4]" />
          <ResponsiveDialogTitle className="truncate font-display text-base font-semibold tracking-tight">
            {t.workspaceSplitCutTitle}: {title}
          </ResponsiveDialogTitle>
        </div>
        <ResponsiveDialogDescription className="text-xs leading-relaxed text-muted-foreground">
          {t.workspaceSplitCutDescription}
        </ResponsiveDialogDescription>
      </ResponsiveDialogHeader>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain bg-background/50 p-3 sm:p-4">
        {previewQuery.isError && !hasPlayableSource && (
          <Alert variant="destructive" className="py-2.5">
            <CircleAlert aria-hidden="true" className="size-4" />
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span>{previewQuery.error?.message || t.workspaceSplitCutError}</span>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    aria-label={t.retry}
                    className="size-11 sm:size-8"
                    onClick={() => void previewQuery.refetch()}
                  >
                    <RotateCcw aria-hidden="true" className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t.retry}</TooltipContent>
              </Tooltip>
            </AlertDescription>
          </Alert>
        )}

        <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_300px] lg:grid-cols-[minmax(0,1fr)_340px]">
          {/* Live 9:16 Split Screen Preview Well */}
          <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  {t.sourceMonitor}
                </span>
                {isExpandingSource && (
                  <span
                    role="status"
                    className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                  >
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3 animate-spin motion-reduce:animate-none"
                    />
                    {t.clipEditorSourceExpanding}
                  </span>
                )}
              </div>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => {
                      const nextMuted = !muted
                      if (primaryVideoRef.current) primaryVideoRef.current.muted = nextMuted
                      setMuted(nextMuted)
                    }}
                    aria-label={muted ? t.unmuteClip : t.muteClip}
                    className="size-11 text-muted-foreground hover:text-foreground sm:size-7"
                  >
                    {muted ? (
                      <VolumeX className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Volume2 className="size-3.5" aria-hidden="true" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {muted ? t.unmuteClip : t.muteClip}
                </TooltipContent>
              </Tooltip>
            </div>

            {hasPlayableSource &&
              (sourcePrep?.status === "failed" ||
                retryPrimaryMutation.isError ||
                (previewQuery.isError && !isExpandingSource)) && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 border-b border-border bg-muted/60 px-3 py-1.5 text-xs text-foreground"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <CircleAlert
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-destructive"
                    />
                    <span className="min-w-0 leading-snug">
                      {st.mainVideo}:{" "}
                      {retryPrimaryMutation.error?.message ||
                        (sourcePrep?.status === "failed"
                          ? resolveEditorSourcePrepError(
                              sourcePrep,
                              sourceErrorMessages,
                              st.syncPrimaryUnavailable,
                            )
                          : previewQuery.error?.message || t.workspaceSplitCutError)}
                    </span>
                  </div>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="outline"
                        aria-label={t.retry}
                        className="size-11 shrink-0 sm:size-7"
                        disabled={retryPrimaryMutation.isPending}
                        onClick={() => {
                          if (sourcePrep?.status === "failed") {
                            retryPrimaryMutation.mutate()
                          } else {
                            retryPrimaryMutation.reset()
                            void previewQuery.refetch()
                          }
                        }}
                      >
                        <RotateCcw aria-hidden="true" className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">{t.retry}</TooltipContent>
                  </Tooltip>
                </div>
              )}

            {(failedSecondaryExpansion ||
              (Boolean(secondarySource?.url) && retrySecondaryMutation.isError)) && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 border-b border-border bg-muted/60 px-3 py-1.5 text-xs text-foreground"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <CircleAlert
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-destructive"
                  />
                  <span className="min-w-0 leading-snug">
                    {st.broll}:{" "}
                    {retrySecondaryMutation.error?.message ||
                      resolveEditorSourcePrepError(
                        failedSecondaryExpansion,
                        sourceErrorMessages,
                        st.syncPreviewUnavailable,
                      )}
                  </span>
                </div>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="outline"
                      aria-label={t.retry}
                      className="size-11 shrink-0 sm:size-7"
                      disabled={retrySecondaryMutation.isPending}
                      onClick={() => {
                        const targetId =
                          failedSecondaryExpansion?.range.clipId ?? activeSecondaryClip?.id
                        if (targetId) retrySecondaryMutation.mutate(targetId)
                      }}
                    >
                      <RotateCcw aria-hidden="true" className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{t.retry}</TooltipContent>
                </Tooltip>
              </div>
            )}

            <div className="relative flex min-h-[280px] flex-1 items-center justify-center bg-zinc-950 p-3 sm:min-h-[340px]">
              {!previewQuery.data && previewQuery.isPending ? (
                <div
                  role="status"
                  className="flex flex-col items-center justify-center gap-2.5 px-4 text-center text-xs text-white/85"
                >
                  <LoaderCircle
                    aria-hidden="true"
                    className="size-7 animate-spin text-[#5CE1C4] motion-reduce:animate-none"
                  />
                  <p>{t.workspaceSplitCutLoading}</p>
                </div>
              ) : activeSecondaryClip ? (
                <div className="relative aspect-[9/16] h-[280px] max-w-full overflow-hidden rounded-lg bg-black shadow-lg sm:h-[340px]">
                  <EditorSplitPreview
                    primaryVideoRef={primaryVideoRef}
                    secondaryVideoRef={secondaryVideoRef}
                    splitScreen={effectiveSplitScreen}
                    layeredFreeCrop={freeCrop}
                    sourceDisplayWidth={sourceFields.sourceDisplayWidth}
                    sourceDisplayHeight={sourceFields.sourceDisplayHeight}
                    secondaryClip={activeSecondaryClip}
                    allClips={validSecondaryClips}
                    primarySegments={resolvedPrimarySegments}
                    secondarySegments={resolvedSecondarySegments}
                    splitParts={splitParts}
                    primarySrc={primarySrc}
                    primaryBlocked={primaryBlocked}
                    primaryPrep={sourcePrep}
                    primaryRetryPending={retryPrimaryMutation.isPending}
                    primaryRetryError={retryPrimaryMutation.error?.message}
                    onRetryPrimary={() => retryPrimaryMutation.mutate()}
                    secondarySource={secondarySource}
                    secondarySources={mergedSecondarySources}
                    secondarySegmentStartSec={secondarySegmentStartSec}
                    secondaryRetryPending={retrySecondaryMutation.isPending}
                    secondaryRetryError={retrySecondaryMutation.error?.message}
                    onRetrySecondary={(clipId) => {
                      if (clipId) retrySecondaryMutation.mutate(clipId)
                    }}
                    trimStartSec={start}
                    trimEndSec={end}
                    primaryOffsetSec={offset}
                    primarySegmentMap={primarySegmentMap}
                    muted={muted}
                    onTogglePlay={togglePlay}
                    onPrimaryLoadedMetadata={(d) => {
                      if (Number.isFinite(d) && d > 0) setDuration(d)
                      seek(cursorRef.current)
                    }}
                    onPrimaryPlay={() => setPlaying(true)}
                    onPrimaryPause={() => setPlaying(false)}
                    onPrimaryEnded={() => setPlaying(false)}
                    onPrimaryTimeUpdate={(timeSec) => setCursor(timeSec)}
                  />
                </div>
              ) : (
                <p className="text-xs text-white/75">{st.need}</p>
              )}
            </div>
          </div>

          {/* Sync Offset Control Panel */}
          <aside className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-3.5">
            {splitParts && splitParts.length > 1 && (
              <div className="space-y-1.5 rounded-md border border-border/70 bg-secondary/20 p-2 text-xs">
                <span className="font-medium text-foreground">{t.editorSplitPartsLabel}</span>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label={t.editorSplitPartsLabel}>
                  {splitParts.map((part, pIdx) => {
                    const isCurrent = activePartLookup?.partIndex === pIdx
                    return (
                      <Button
                        key={`ws-part-tab-${pIdx}`}
                        type="button"
                        size="sm"
                        variant={isCurrent ? "default" : "outline"}
                        aria-pressed={isCurrent}
                        onClick={() => {
                          const firstIdx = part.primaryCutIndices[0] ?? 0
                          let outSec = 0
                          for (let i = 0; i < firstIdx && i < resolvedPrimarySegments.length; i += 1) {
                            outSec += primarySegmentDuration(resolvedPrimarySegments[i], true)
                          }
                          seek(outSec)
                        }}
                        className="h-7 px-2 text-[11px]"
                      >
                        {t.reviewPartLabel.replace("{n}", String(pIdx + 1))}
                      </Button>
                    )
                  })}
                </div>
              </div>
            )}
            {validSecondaryClips.length > 1 && activeSecondarySegment && (
              <>
                <SplitSegmentClipControl
                  clips={validSecondaryClips}
                  segment={activeSecondarySegment}
                  segmentIndex={activeSecondarySegmentIndex}
                  onChangeClipId={handleChangeSecondarySegmentClip}
                />
                {splitScreen.matchMode === "auto" && !splitTimeline && !splitParts?.length && (
                  <p className="rounded-md border border-border/70 bg-muted/40 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground">
                    {st.syncAutoMatchHint}
                  </p>
                )}
                <Separator />
              </>
            )}
            <SplitSyncOffsetControl
              value={activePartSyncOffset}
              onChange={(nextVal) => {
                if (splitParts?.length && activePartLookup && activePartLookup.part.kind === "broll") {
                  const clamped = clampSplitSyncOffset(nextVal)
                  setSplitParts((prev) =>
                    prev?.map((part, idx) =>
                      idx === activePartLookup.partIndex && part.kind === "broll"
                        ? { ...part, ...(clamped !== 0 ? { syncOffsetSec: clamped } : { syncOffsetSec: undefined }) }
                        : part,
                    ),
                  )
                } else {
                  setSyncOffsetSec(nextVal)
                }
              }}
              loopSecondary={activePartLoop}
              loopDisabled={!hasSecondaryVideo || (Boolean(splitParts?.length) && !activeBrollPart)}
              onLoopChange={(nextLoop) => {
                if (splitParts?.length && activePartLookup && activePartLookup.part.kind === "broll") {
                  setSplitParts((prev) =>
                    prev?.map((part, idx) =>
                      idx === activePartLookup.partIndex && part.kind === "broll"
                        ? { ...part, ...(nextLoop ? { loopSecondary: true } : { loopSecondary: undefined }) }
                        : part,
                    ),
                  )
                } else {
                  setLoopSecondary(nextLoop)
                }
              }}
            />
            {((!isolatedScope && !splitParts?.length && multiRangeNote) || activePartLoop) && (
              <p className="rounded-md border border-border/70 bg-muted/40 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground">
                {!isolatedScope && !splitParts?.length && multiRangeNote
                  ? t.workspaceSplitCutMultiRangeNote
                  : t.workspaceSplitCutLoopNote}
              </p>
            )}
            <p className="mt-auto hidden text-[11px] leading-relaxed text-muted-foreground md:block">
              {t.workspaceSplitCutPlayheadHint}
            </p>
          </aside>
        </div>

        {/* Dual-track Primary + Secondary Cut Timeline */}
        <EditorTimeline
          settings={timelineSettings}
          offset={offset}
          duration={duration}
          cursor={cursor}
          playing={playing}
          validTrim={canApply}
          splitCut={splitCutTimelineProps}
          showOverlayTracks={false}
          onTogglePlay={togglePlay}
          onSeek={seek}
          onStep={stepPlayhead}
          onChangeTrim={() => {}}
          onSelectTab={() => {}}
        />
      </div>

      <ResponsiveDialogFooter className="flex-wrap items-center gap-2 border-t border-border bg-card px-4 py-3 sm:px-5">
        {applyBlockMessage && (
          <p role="status" className="mr-auto text-xs leading-snug text-muted-foreground">
            {applyBlockMessage}
          </p>
        )}
        <Button
          type="button"
          variant="outline"
          onClick={() => onOpenChange(false)}
          className="min-h-11 sm:min-h-9"
        >
          {t.cancel}
        </Button>
        <Button
          type="button"
          disabled={!canApply}
          onClick={handleApply}
          className="min-h-11 gap-1.5 sm:min-h-9"
        >
          <Scissors aria-hidden="true" className="size-4" />
          {t.workspaceSplitCutApply}
        </Button>
      </ResponsiveDialogFooter>
    </>
  )
}
