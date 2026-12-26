import { useLayerAssets, useLayerTools } from "@/components/layer-tools"
import { liveHookCenter, resolveMicroPromptText, resolveTwoPanelPcts } from "@clipper/shared"
import {
  DEFAULT_FREE_CROP,
  freeCropWindow,
  isLayeredFreeCropActive,
  normalizeFreeCrop,
  normalizeLegacyFreeCrop,
  resolveFreeCropTargetSize,
  splitScreenPanelMetrics,
  seedInitialFreeCropLayer,
  createAddedFreeCropLayer,
} from "@/lib/free-crop"
import { HookMotionControls, HookOverlayPositionControl, useHookMotion } from "@/components/hook-motion"
import { isNoHookMotion, parseHookMotion } from "@/lib/hook-motion"
import {
  HOOK_DISPLAY_MODES,
  HOOK_OVERLAY_DURATION_PRESETS,
  normalizeHookOverlayDuration,
  resolveEditorHookDisplayMode,
  type HookDisplayMode,
  type HookOverlayDuration,
} from "@/lib/engagement"
import { createFileRoute, Link, redirect } from "@tanstack/react-router"
import { apiUrl } from "@/lib/desktop"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useForm, useStore } from "@tanstack/react-form"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  ArrowLeft,
  ArrowUpDown,
  CircleAlert,
  CopyPlus,
  Crop,
  Layers,
  LoaderCircle,
  PanelTop,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Scan,
  Sparkles,
  Stamp,
  Volume2,
  VolumeX,
} from "lucide-react"
import { toast } from "sonner"
import { WorkspaceShell } from "@/components/chrome"
import { CaptionStyleEditor } from "@/components/caption-style-editor"
import { EditorBrandPanel } from "@/components/editor-brand-panel"
import {
  EditorCropPreview,
  EditorSourceCropOverlay,
  LayeredFreeCropCanvas,
} from "@/components/editor-crop-preview"
import {
  EditorSplitPreview,
  EditorThreePanelPreview,
  triggerSplitSecondaryPlay,
} from "@/components/editor-split-preview"
import { LayeredFreeCropEditor } from "@/components/free-crop-monitor"
import {
  EditorTimeline,
  type InspectorTab,
  type NleTimelineProps,
  type SplitTrackId,
  type TimelineMode,
} from "@/components/editor-timeline"
import { useSplitText } from "@/components/media-source-picker"
import { ReviewClipDialog } from "@/components/review-clip-dialog"
import {
  SplitSegmentClipControl,
  SplitSyncOffsetControl,
} from "@/components/split-sync-offset-control"
import { useWatermarkLibrary } from "@/components/watermark-manager"
import {
  WatermarkOverlay,
  type WatermarkOverlayLayer,
} from "@/components/watermark-overlay"
import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { DEFAULT_CAPTION_STYLE } from "@/lib/caption-style"
import { getCurrentUser } from "@/lib/auth"
import { api, clipStreamUrl, fetchSourceInfo, type ApiError, type AspectRatio } from "@/lib/api"
import {
  CROP_PRESETS,
  WORKSPACE_PREVIEW_SOURCE_PATH,
  addEditorBrollClip,
  cancelRenderPath,
  conflictRenderId,
  cropMax,
  defaultLayout,
  editorRendersQueryKey,
  cropSourceReadyForSave,
  editorSourcePlanQueryPath,
  editorSourceRetryBody,
  firstSplitPreviewVideo,
  isCancelledRenderError,
  isCaptionSourceIncompleteError,
  isCompositionStaleError,
  isRangeCoveredBySource,
  mapProxySecToSourceSec,
  mapSourceSecToProxySec,
  replaceEditorBrollClip,
  resolveActiveSourceSegmentMap,
  resolveEditorSourcePrepError,
  resolveEditorSourceRequestPlan,
  resolveFailedEditorRender,
  resolveHydratedEditorSettings,
  retainEditorSourcePreviews,
  secondaryClipSourceIdentity,
  secondaryRangeCovered,
  secondarySourceRangeKey,
  settleEditorRenderCache,
  shouldAutoNavigateFinishedRender,
  uncoveredSecondarySourceRanges,
  type ClipEditorSourceErrorCode,
  type EditorSourceErrorMessages,
  type EditorSourceFields,
  type EditorSourceRequestPlan,
  needsOriginalSourceClip,
  originalPreviewReady,
  sourcePreviewBlocked as isSourcePreviewBlocked,
  prepareEditorSaveSettings,
  renderPollInterval,
  renderStatusPath,
  settingsDiffer,
  validTrim,
  type ClipEditorRenderMode,
  type CropPresetId,
  type EditorData,
  type RenderStatus,
  type SecondarySourcePreview,
  type SecondarySourceRangeParam,
  type Settings,
  type WorkspacePreviewSourceClipInput,
  type WorkspacePreviewSourceResponse,
} from "@/lib/clip-editor"
import { createSplitClipId } from "@/lib/review-image"
import { useWorkspaceUser } from "@/lib/demo-context"
import {
  EMPTY_EDITOR_HISTORY,
  applyCaptionCueEdit,
  buildPrimaryTimelineMap,
  evaluateMotionAtFrame,
  needsCompositionPreviewForMotion,
  outputFrameToSource,
  projectCaptionInstances,
  pushHistorySnapshot,
  redoHistory,
  reflowMotionSegments,
  removeMotionSegment,
  resolveActiveCaptionAtFrame,
  secToFrame,
  sourceToOutputFrame,
  uncoveredPrimaryRanges,
  undoHistory,
  upsertMotionSegment,
  type EditorHistorySnapshot,
  type EditorHistoryState,
  type ProjectedCaptionInstance,
} from "@/lib/editor-nle"
import {
  TIMELINE_FPS,
  type EditorCaptionSource,
  type EditorCaptionSourceStatus,
  type EditorCompositionPreview,
  type EditorFilmstripSources,
  type MotionSegment,
} from "@/lib/editor-nle-types"
import type { SplitPart } from "@clipper/shared"
import {
  deletePrimarySegment,
  deleteSecondarySegment,
  preserveSplitTimelineOnPrimaryEdit,
  primaryOutputDuration,
  primaryOutputToSource,
  primarySourceToOutput,
  remapSplitPartsAfterPrimaryEdit,
  resolveActiveSplitPartAtOutputTime,
  resolvePrimarySegments,
  resolveSecondarySegments,
  splitPrimaryAtOutputTime,
  splitSecondaryAtOutputTime,
  trimPrimarySegment,
  trimSecondarySegment,
} from "@/lib/split-cuts"
import { parseHookTemplate } from "@/lib/hook-template"
import { HookTemplatePicker } from "@/components/hook-template-picker"
import { HookTemplatePreview } from "@/components/hook-template-preview"
import { useLanguage, useT } from "@/lib/i18n"
import {
  normalizeSourceWatermark,
  prepareSourceWatermarkPayload,
  resolveSourceWatermarkPreviewText,
  type SourceChannelInfo,
  type SourceWatermarkPlatform,
} from "@/lib/source-watermark"
import { cn } from "@/lib/utils"
import {
  SPLIT_SCREEN_MAX_CLIPS,
  clampSplitSyncOffset,
  formatSplitProportions,
  isSplitLoopSecondaryEffective,
  resolveSplitLoopSecondary,
  resolveSplitSyncOffset,
  type MediaCutSegment,
  type SplitScreenClipSource,
  type SplitScreenSegment,
} from "@/lib/split-screen"
import {
  defaultWatermarkSettings,
  isVideoWatermark,
  normalizeWatermarkSettingsList,
  serializeWatermarkList,
  stripLayerId,
  toWatermarkLayer,
  type Watermark,
  type WatermarkLayer,
  type WatermarkSettings,
} from "@/lib/watermark"
import type { Outro } from "@/lib/outro"

export const Route = createFileRoute("/clips_/$clipId/edit")({
  beforeLoad: async ({ location }) => {
    const user = await getCurrentUser()
    if (!user)
      throw redirect({ to: "/login", search: { redirect: location.href } })
    return { user }
  },
  component: EditorPage,
})

const endpoint = (id: string) => `/clips/${encodeURIComponent(id)}/editor`

function formatElapsed(seconds: number | undefined) {
  const total = Math.max(0, Math.round(seconds ?? 0))
  return `${Math.floor(total / 60).toString().padStart(2, "0")}:${(total % 60).toString().padStart(2, "0")}`
}

function hasPreparingSecondary(data?: EditorData): boolean {
  return Object.values(data?.secondarySources ?? {}).some(
    (entry) => entry?.prep?.status === "preparing",
  )
}

function EditorPage() {
  const { clipId } = Route.useParams()
  const { user } = Route.useRouteContext()
  const t = useT()
  const query = useQuery({
    queryKey: ["clip-editor", clipId],
    queryFn: () => api<EditorData>(endpoint(clipId)),
    staleTime: 0,
    refetchOnMount: "always",
    refetchInterval: (state) =>
      state.state.data?.captionSourceStatus === "preparing" ? 2000 : false,
  })

  const editorKey = query.data
    ? `${clipId}:${query.data.clip.editorRevision ?? 0}`
    : clipId

  return (
    <WorkspaceShell user={user}>
      {query.data ? (
        <Editor key={editorKey} data={query.data} />
      ) : query.error ? (
        <div className="mx-auto max-w-2xl py-8">
          <Alert variant="destructive">
            <CircleAlert className="size-4" aria-hidden="true" />
            <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
              <span>{query.error.message}</span>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" asChild>
                  <Link to="/clips">{t.clipEditorBack}</Link>
                </Button>
                <Button size="sm" onClick={() => query.refetch()}>
                  {t.retry}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        </div>
      ) : (
        <div
          role="status"
          aria-label={t.clipEditorLoading}
          className="space-y-3"
        >
          <Skeleton className="h-12 w-full rounded-xl" />
          <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_360px]">
            <div className="space-y-3">
              <Skeleton className="h-[380px] w-full rounded-xl" />
              <Skeleton className="h-[170px] w-full rounded-xl" />
            </div>
            <Skeleton className="h-[562px] w-full rounded-xl" />
          </div>
        </div>
      )}
    </WorkspaceShell>
  )
}

type MonitorView = "split" | "source" | "output"

type SecondaryPrepFailure = {
  range: SecondarySourceRangeParam
  errorCode?: ClipEditorSourceErrorCode
  error?: string
}
const editorSourceKey = (clipId: string, rangeKey: string, secondary?: SecondarySourceRangeParam | null) =>
  ["clip-editor-source", clipId, rangeKey, secondarySourceRangeKey(secondary)]

const SHORTCUT_COMMIT_DEBOUNCE_MS = 350
const FRAME_SEC = 1 / TIMELINE_FPS
const SHIFT_STEP_SEC = 15 / TIMELINE_FPS

function Editor({ data }: { data: EditorData }) {
  const { clip } = data
  const { user } = useWorkspaceUser()
  const editorRendersKey = editorRendersQueryKey(user?.id)
  const t = useT()
  const st = useSplitText()
  const { language } = useLanguage()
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
  const initialSourceWatermark = useMemo(
    () => normalizeSourceWatermark(data.settings.sourceWatermark),
    [data.settings.sourceWatermark],
  )
  const initialSettings = useMemo<Settings>(
    () => ({
      ...data.settings,
      sourceWatermark: initialSourceWatermark,
    }),
    [data.settings, initialSourceWatermark],
  )
  const { settings: rawHydratedSettings } = useMemo(
    () => resolveHydratedEditorSettings(data),
    [data],
  )
  const hydratedSettings = useMemo<Settings>(
    () => ({
      ...rawHydratedSettings,
      sourceWatermark: normalizeSourceWatermark(rawHydratedSettings.sourceWatermark),
    }),
    [rawHydratedSettings],
  )
  const hydratedSignature = useMemo(
    () => JSON.stringify(hydratedSettings),
    [hydratedSettings],
  )
  const lastHydratedSignatureRef = useRef(hydratedSignature)

  const form = useForm({ defaultValues: { settings: hydratedSettings } })
  const formTouched = useStore(form.store, (state) => state.isTouched)
  const s = useStore(form.store, (state) => state.values.settings)
  const patch = useCallback(
    (changes: Partial<Settings>) =>
      form.setFieldValue("settings", (old) => ({ ...old, ...changes })),
    [form],
  )

  const layout = s.facecamLayout
  const splitScreen = s.splitScreen
  const isTwoPanelSplit = Boolean(
    splitScreen?.enabled && splitScreen.layout !== "three_panel",
  )
  const isThreePanelSplit = Boolean(
    splitScreen?.enabled && splitScreen.layout === "three_panel",
  )
  const normalizedFreeCrop = useMemo(() => normalizeFreeCrop(s.freeCrop), [s.freeCrop])
  const layeredCrop =
    !layout && !s.twoSpeakers && isLayeredFreeCropActive(s.reframe, normalizedFreeCrop)
      ? normalizedFreeCrop
      : null
  const [canvasEditing, setCanvasEditing] = useState(false)
  const [brokenRawSource, setBrokenRawSource] = useState<string | null>(null)
  const [brollDialog, setBrollDialog] = useState<{
    mode: "replace" | "add"
    targetClipId?: string
    initialClip: SplitScreenClipSource
  } | null>(null)
  const brollTriggerRef = useRef<HTMLButtonElement | null>(null)
  const [draftSecondarySources, setDraftSecondarySources] = useState<
    Record<string, SecondarySourcePreview>
  >({})
  const [draftBrollPrep, setDraftBrollPrep] = useState<{
    status: "idle" | "preparing" | "error"
    clipId?: string
    clip?: SplitScreenClipSource
    message?: string
  }>({ status: "idle" })
  const draftBrollPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const draftBrollPrepGenRef = useRef(0)
  useEffect(
    () => () => {
      draftBrollPrepGenRef.current += 1
      if (draftBrollPollTimerRef.current) clearTimeout(draftBrollPollTimerRef.current)
    },
    [],
  )
  const initialClipIdentities = useMemo(() => {
    const map = new Map<string, string>()
    for (const c of data.settings.splitScreen?.clips ?? []) {
      map.set(c.id, secondaryClipSourceIdentity(c))
    }
    return map
  }, [data.settings.splitScreen?.clips])
  const activeSplitParts = useMemo(
    () => (Array.isArray(s.splitParts) && s.splitParts.length > 0 ? s.splitParts : null),
    [s.splitParts],
  )
  const [ambiguousCutIndices, setAmbiguousCutIndices] = useState<number[]>([])
  const resolvedPrimarySegments = useMemo(
    () => resolvePrimarySegments(s.start, s.end, s.primarySegments),
    [s.start, s.end, s.primarySegments],
  )
  const totalOutDuration = useMemo(
    () => primaryOutputDuration(resolvedPrimarySegments),
    [resolvedPrimarySegments],
  )
  const video = useRef<HTMLVideoElement>(null)
  const secondaryVideo = useRef<HTMLVideoElement>(null)
  const primaryTimelineMap = useMemo(
    () => buildPrimaryTimelineMap(resolvedPrimarySegments),
    [resolvedPrimarySegments],
  )
  const totalOutFrames = Math.max(6, primaryTimelineMap.totalFrames)
  // Unified 30fps output-relative cursor (0 .. totalOutDuration) across ALL clip layouts.
  const [cursor, setCursor] = useState(0)
  const cursorRef = useRef(cursor)
  cursorRef.current = cursor
  const seekGenRef = useRef(0)

  const activePartLookup = useMemo(
    () =>
      activeSplitParts
        ? resolveActiveSplitPartAtOutputTime(resolvedPrimarySegments, activeSplitParts, cursor)
        : null,
    [activeSplitParts, cursor, resolvedPrimarySegments],
  )
  const activeBrollPart =
    activePartLookup?.part.kind === "broll" ? activePartLookup.part : null
  const persistedResolvedSplitTimeline = useMemo(() => {
    if (s.resolvedSplitTimeline !== undefined) {
      return s.resolvedSplitTimeline?.length ? s.resolvedSplitTimeline : undefined
    }
    if (s.start === data.settings.start && s.end === data.settings.end) {
      return data.resolvedSplitTimeline?.length
        ? data.resolvedSplitTimeline
        : data.settings.resolvedSplitTimeline?.length
          ? data.settings.resolvedSplitTimeline
          : undefined
    }
    return undefined
  }, [
    data.resolvedSplitTimeline,
    data.settings.end,
    data.settings.resolvedSplitTimeline,
    data.settings.start,
    s.end,
    s.resolvedSplitTimeline,
    s.start,
  ])
  const effectiveSplitTimeline =
    activeSplitParts
      ? activeBrollPart?.splitTimeline
      : s.splitTimeline !== undefined
        ? s.splitTimeline
        : s.start === data.settings.start && s.end === data.settings.end && data.splitTimeline?.length
          ? data.splitTimeline
          : persistedResolvedSplitTimeline
  const firstVideo = useMemo(
    () =>
      firstSplitPreviewVideo(
        splitScreen?.clips ?? [],
        effectiveSplitTimeline ?? undefined,
      ),
    [splitScreen?.clips, effectiveSplitTimeline],
  )
  const firstVideoClip = firstVideo?.clip ?? null
  const secondarySegmentStartSec = firstVideo?.sourceStartSec ?? 0
  const activeSecondaryClip = firstVideoClip ?? splitScreen?.clips[0] ?? null
  const showSplitPreview = Boolean(
    isTwoPanelSplit && activeSecondaryClip && !layout,
  )
  const activePartSyncOffset = activeBrollPart
    ? clampSplitSyncOffset(activeBrollPart.syncOffsetSec)
    : resolveSplitSyncOffset(splitScreen)
  const activePartLoop = activeBrollPart
    ? Boolean(
        activeBrollPart.loopSecondary &&
          (splitScreen?.clips ?? []).some((c) => c.mediaType !== "image"),
      )
    : isSplitLoopSecondaryEffective(splitScreen)
  const activeSecondaryDuration = activePartLookup
    ? activePartLookup.partDurationSec
    : totalOutDuration
  const activeSecondaryCursor = activePartLookup
    ? activePartLookup.partLocalTimeSec
    : cursor
  const resolvedSecondarySegments = useMemo(() => {
    if (!showSplitPreview || !splitScreen) return []
    if (activeSplitParts) {
      if (!activeBrollPart) return []
      return resolveSecondarySegments(
        activeBrollPart.splitTimeline,
        splitScreen.clips,
        activeSecondaryDuration,
        { loopSecondary: activePartLoop },
      )
    }
    return resolveSecondarySegments(
      effectiveSplitTimeline,
      splitScreen.clips,
      totalOutDuration,
      { loopSecondary: activePartLoop },
    )
  }, [
    activeBrollPart,
    activePartLoop,
    activeSecondaryDuration,
    activeSplitParts,
    effectiveSplitTimeline,
    showSplitPreview,
    splitScreen,
    totalOutDuration,
  ])

  const [timelineMode, setTimelineMode] = useState<TimelineMode>("normal")
  const [timelineExpanded, setTimelineExpanded] = useState(false)
  const [selectedTrack, setSelectedTrack] = useState<SplitTrackId>("primary")
  const [selectedSegmentIndex, setSelectedSegmentIndex] = useState(0)
  const [selectedCueInstanceId, setSelectedCueInstanceId] = useState<string | null>(null)
  const [selectedMotionId, setSelectedMotionId] = useState<string | null>(null)
  const [history, setHistory] = useState<EditorHistoryState>(EMPTY_EDITOR_HISTORY)
  const dragBeforeSnapshotRef = useRef<EditorHistorySnapshot | null>(null)
  const shortcutCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (shortcutCommitTimerRef.current) clearTimeout(shortcutCommitTimerRef.current)
    },
    [],
  )
  const [duration, setDuration] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [tab, setTab] = useState<InspectorTab>("framing")
  const [monitorView, setMonitorView] = useState<MonitorView>("split")
  const [activeCropPanel, setActiveCropPanel] = useState<"facecam" | "content">(
    "facecam",
  )
  const [showSafeZone, setShowSafeZone] = useState(false)
  const [showHookPreview, setShowHookPreview] = useState(false)
  const [confirmOverwrite, setConfirmOverwrite] = useState(false)

  const [watermarkLayers, setWatermarkLayers] = useState<WatermarkLayer[]>(() =>
    normalizeWatermarkSettingsList(hydratedSettings.watermark).map((layer) =>
      toWatermarkLayer(layer),
    ),
  )
  const watermarkLayersRef = useRef(watermarkLayers)
  watermarkLayersRef.current = watermarkLayers
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(
    () => watermarkLayers[0]?.layerId ?? null,
  )

  const commitWatermarkLayers = useCallback(
    (next: WatermarkLayer[], nextSelectedId?: string | null) => {
      watermarkLayersRef.current = next
      setWatermarkLayers(next)
      patch({ watermark: serializeWatermarkList(next) })
      if (nextSelectedId !== undefined) {
        setSelectedLayerId(nextSelectedId)
      } else {
        setSelectedLayerId((sel) =>
          sel && next.some((layer) => layer.layerId === sel)
            ? sel
            : (next[0]?.layerId ?? null),
        )
      }
    },
    [patch],
  )

  const navigate = Route.useNavigate()
  const client = useQueryClient()

  const marks = useWatermarkLibrary()
  const outros = useQuery({
    queryKey: ["editor-outros"],
    queryFn: () => api<Outro[]>("/outros"),
  })

  const watermarkList = useMemo(() => marks.data ?? [], [marks.data])
  const { watermarkMap, missingText } = useLayerAssets(watermarkLayers, watermarkList)

  const rawSourceUrl =
    clip.url && /^https?:\/\//i.test(clip.url.trim()) ? clip.url.trim() : ""
  const sourceInfoQuery = useQuery({
    queryKey: ["jobs", "source-info", rawSourceUrl],
    queryFn: () => fetchSourceInfo(rawSourceUrl),
    enabled: Boolean(
      s.sourceWatermark &&
        s.sourceWatermark.format !== "custom" &&
        rawSourceUrl,
    ),
    staleTime: 5 * 60 * 1000,
    retry: false,
  })

  const effectiveSourceInfo = useMemo<SourceChannelInfo | undefined>(() => {
    if (sourceInfoQuery.data) return sourceInfoQuery.data
    const sw = s.sourceWatermark
    if (!sw?.resolvedText) return undefined
    return {
      channelName: sw.resolvedText,
      channelUrl: null,
      displayUrl: sw.resolvedText,
      platform: sw.resolvedPlatform ?? null,
      title: null,
    }
  }, [sourceInfoQuery.data, s.sourceWatermark])

  const sourceWatermarkPreview = useMemo(() => {
    if (!s.sourceWatermark) {
      return {
        text: "",
        isPlaceholder: true,
        platform: null as SourceWatermarkPlatform | null,
      }
    }
    return resolveSourceWatermarkPreviewText(
      s.sourceWatermark,
      effectiveSourceInfo,
      rawSourceUrl,
      {
        channelUrl: t.sourceWatermarkPlaceholderUrl,
        channelName: t.sourceWatermarkPlaceholderName,
        custom: t.sourceWatermarkPlaceholderCustom,
      },
    )
  }, [
    s.sourceWatermark,
    effectiveSourceInfo,
    rawSourceUrl,
    t.sourceWatermarkPlaceholderUrl,
    t.sourceWatermarkPlaceholderName,
    t.sourceWatermarkPlaceholderCustom,
  ])

  const preparedSourceWatermark = useMemo(
    () =>
      prepareSourceWatermarkPayload(
        s.sourceWatermark ?? null,
        effectiveSourceInfo,
        rawSourceUrl,
      ),
    [s.sourceWatermark, effectiveSourceInfo, rawSourceUrl],
  )

  const overlayLayers = useMemo<WatermarkOverlayLayer[]>(
    () =>
      watermarkLayers.flatMap((layer) => {
        const watermark = watermarkMap.get(layer.watermarkId)
        return watermark ? [{ layer, watermark }] : []
      }),
    [watermarkLayers, watermarkMap],
  )

  const handleToggleWatermark = useCallback(
    (enabled: boolean) => {
      if (!enabled) {
        commitWatermarkLayers([], null)
        return
      }
      const firstAsset = watermarkList[0]
      if (!firstAsset) return
      const created = toWatermarkLayer(defaultWatermarkSettings(firstAsset.id, 0))
      commitWatermarkLayers([created], created.layerId)
    },
    [commitWatermarkLayers, watermarkList],
  )

  const handleUpdateWatermarkLayer = useCallback(
    (
      layerId: string,
      updater: (layer: WatermarkLayer) => WatermarkSettings,
    ) => {
      const next = watermarkLayersRef.current.map((layer) =>
        layer.layerId === layerId
          ? { ...updater(layer), layerId: layer.layerId }
          : layer,
      )
      commitWatermarkLayers(next)
    },
    [commitWatermarkLayers],
  )

  const handleMoveWatermarkLayer = useCallback(
    (layerId: string, direction: -1 | 1) => {
      const current = watermarkLayersRef.current
      const idx = current.findIndex((layer) => layer.layerId === layerId)
      const target = idx + direction
      if (idx < 0 || target < 0 || target >= current.length) return
      const next = [...current]
      const [moved] = next.splice(idx, 1)
      next.splice(target, 0, moved)
      commitWatermarkLayers(next)
    },
    [commitWatermarkLayers],
  )

  const handleRemoveWatermarkLayer = useCallback(
    (layerId: string) => {
      const next = watermarkLayersRef.current.filter(
        (layer) => layer.layerId !== layerId,
      )
      commitWatermarkLayers(next)
    },
    [commitWatermarkLayers],
  )

  const handleSelectWatermarkAsset = useCallback(
    (watermark: Watermark) => {
      if (!watermark.id) return
      const current = watermarkLayersRef.current
      if (current.length === 0) {
        const created = toWatermarkLayer(
          defaultWatermarkSettings(watermark.id, 0),
        )
        commitWatermarkLayers([created], created.layerId)
        return
      }
      const targetId =
        selectedLayerId && current.some((l) => l.layerId === selectedLayerId)
          ? selectedLayerId
          : current[0].layerId
      const next = current.map((layer) =>
        layer.layerId === targetId
          ? {
              ...stripLayerId(layer),
              watermarkId: watermark.id,
              ...(isVideoWatermark(watermark) ? {} : { chromaKey: undefined }),
              layerId: layer.layerId,
            }
          : layer,
      )
      commitWatermarkLayers(next, targetId)
    },
    [commitWatermarkLayers, selectedLayerId],
  )

  const handleDeleteWatermarkAsset = useCallback(
    (deletedId: string) => {
      const next = watermarkLayersRef.current.filter(
        (layer) => layer.watermarkId !== deletedId,
      )
      commitWatermarkLayers(next)
    },
    [commitWatermarkLayers],
  )

  const activeRenderId = data.activeRender?.renderId
  const initiatedRenderIdRef = useRef<string | null>(null)
  const settledRenderIdsRef = useRef<Set<string>>(new Set())
  const [copyDraftSettings, setCopyDraftSettings] = useState<Settings | null>(null)
  const [render, setRender] = useState<{ id: string } | null>(
    activeRenderId ? { id: activeRenderId } : null,
  )
  const [lastAttemptMode, setLastAttemptMode] = useState<ClipEditorRenderMode>(
    () => data.activeRender?.mode ?? data.lastRender?.mode ?? "overwrite",
  )
  useEffect(() => {
    if (activeRenderId && !settledRenderIdsRef.current.has(activeRenderId))
      setRender((current) => current ?? { id: activeRenderId })
  }, [activeRenderId])

  const [compositionNonce, setCompositionNonce] = useState(0)
  const [compositionPreview, setCompositionPreview] = useState<EditorCompositionPreview | null>(null)

  const needsCompositionPreview = useMemo(
    () =>
      needsCompositionPreviewForMotion({
        motionSegments: s.motionSegments,
        reframe: s.reframe,
        facecam: s.facecam,
        facecamLayout: s.facecamLayout,
        twoSpeakers: s.twoSpeakers,
        splitScreen: s.splitScreen,
      }),
    [s.facecam, s.facecamLayout, s.motionSegments, s.reframe, s.splitScreen, s.twoSpeakers],
  )

  // Key clean composition preview on committed base EDL & layout only (never on motion scrubs).
  const compositionBaseSignature = useMemo(() => {
    if (!needsCompositionPreview) return null
    return JSON.stringify({
      revision: clip.editorRevision ?? 0,
      nonce: compositionNonce,
      start: s.start,
      end: s.end,
      primarySegments: s.primarySegments ?? null,
      splitTimeline: s.splitTimeline ?? null,
      resolvedSplitTimeline: s.resolvedSplitTimeline ?? null,
      splitParts: s.splitParts ?? null,
      reframe: s.reframe ?? null,
      freeCrop: s.freeCrop ?? null,
      aspectRatio: s.aspectRatio ?? null,
      facecam: Boolean(s.facecam),
      facecamLayout: s.facecamLayout ?? null,
      twoSpeakers: Boolean(s.twoSpeakers),
      splitScreen: s.splitScreen ?? null,
    })
  }, [
    clip.editorRevision,
    compositionNonce,
    needsCompositionPreview,
    s.aspectRatio,
    s.end,
    s.facecam,
    s.facecamLayout,
    s.freeCrop,
    s.primarySegments,
    s.reframe,
    s.resolvedSplitTimeline,
    s.splitParts,
    s.splitScreen,
    s.splitTimeline,
    s.start,
    s.twoSpeakers,
  ])

  const latestCompInputRef = useRef({ s, preparedSourceWatermark })
  latestCompInputRef.current = { s, preparedSourceWatermark }
  const compositionTriggerRef = useRef<string | null>(null)
  useEffect(() => {
    if (!compositionBaseSignature) {
      compositionTriggerRef.current = null
      setCompositionPreview(null)
      return
    }
    if (compositionTriggerRef.current === compositionBaseSignature) return
    compositionTriggerRef.current = compositionBaseSignature
    setCompositionPreview(null)
    let cancelled = false
    const timer = setTimeout(() => {
      const latest = latestCompInputRef.current
      const prepared = prepareEditorSaveSettings(latest.s, latest.preparedSourceWatermark)
      void api<EditorCompositionPreview>(
        `/clips/${encodeURIComponent(clip.id)}/editor/composition-preview`,
        {
          method: "POST",
          body: JSON.stringify({
            settings: prepared,
            baseRevision: clip.editorRevision ?? 0,
          }),
        },
      )
        .then((res) => {
          if (!cancelled) setCompositionPreview(res)
        })
        .catch(() => {
          if (!cancelled) {
            setCompositionPreview({ status: "unavailable", code: "preview_unavailable" })
          }
        })
    }, 350)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [clip.editorRevision, clip.id, compositionBaseSignature])

  const compositionPollQuery = useQuery({
    queryKey: [
      "clip-editor-composition-preview",
      clip.id,
      compositionPreview?.status === "preparing" ? compositionPreview.key : null,
    ],
    queryFn: ({ signal }) =>
      api<EditorCompositionPreview>(
        `/clips/${encodeURIComponent(clip.id)}/editor/composition-preview/${encodeURIComponent(
          compositionPreview && "key" in compositionPreview && compositionPreview.key
            ? compositionPreview.key
            : "",
        )}`,
        { signal },
      ),
    enabled: Boolean(
      needsCompositionPreview &&
        compositionPreview?.status === "preparing" &&
        compositionPreview.key,
    ),
    retry: false,
    refetchInterval: (q) =>
      q.state.data && q.state.data.status !== "preparing" ? false : 2000,
  })

  useEffect(() => {
    if (compositionPollQuery.data) {
      setCompositionPreview(compositionPollQuery.data)
    }
  }, [compositionPollQuery.data])

  const activeCompositionKey =
    needsCompositionPreview && compositionPreview?.status === "ready"
      ? compositionPreview.key
      : undefined

  const mutation = useMutation({
    mutationFn: ({
      mode,
      settingsOverride,
    }: {
      mode: ClipEditorRenderMode
      settingsOverride?: Settings
    }) => {
      if (missingText && !settingsOverride) throw new Error(t.textLayer.missing)
      const targetSettings = settingsOverride
        ? {
            ...settingsOverride,
            sourceWatermark: normalizeSourceWatermark(settingsOverride.sourceWatermark),
          }
        : s
      const watermarkPayload = settingsOverride
        ? prepareSourceWatermarkPayload(
            targetSettings.sourceWatermark ?? null,
            effectiveSourceInfo,
            rawSourceUrl,
          )
        : preparedSourceWatermark
      return api<{ renderId: string; status: "rendering" }>(endpoint(clip.id), {
        method: "POST",
        body: JSON.stringify({
          mode,
          settings: prepareEditorSaveSettings(targetSettings, watermarkPayload),
          ...(!settingsOverride && activeCompositionKey
            ? { compositionPreviewKey: activeCompositionKey }
            : {}),
        }),
      })
    },
    onMutate: ({ mode, settingsOverride }) => {
      setLastAttemptMode(mode)
      if (mode === "new") {
        const draft = settingsOverride ?? s
        setCopyDraftSettings({
          ...draft,
          sourceWatermark: normalizeSourceWatermark(draft.sourceWatermark),
        })
      }
      setRender(null)
    },
    onSuccess: ({ renderId }) => {
      initiatedRenderIdRef.current = renderId
      settledRenderIdsRef.current.delete(renderId)
      setRender({ id: renderId })
      void client.invalidateQueries({ queryKey: editorRendersKey })
      void client.invalidateQueries({ queryKey: ["clip-editor", clip.id] })
    },
    onError: (error) => {
      if (isCompositionStaleError(error)) {
        toast.info(st.nleCompositionStale)
        setCompositionNonce((n) => n + 1)
        return
      }
      if (isCaptionSourceIncompleteError(error)) {
        toast.error(st.nleCaptionIncompleteSave)
        return
      }
      // Already rendering (e.g. from another tab): follow that render instead of failing.
      const id = conflictRenderId(error)
      if (id) {
        settledRenderIdsRef.current.delete(id)
        setRender({ id })
        void client.invalidateQueries({ queryKey: editorRendersKey })
      }
    },
  })

  const status = useQuery({
    queryKey: ["clip-editor", clip.id, "render", render?.id],
    queryFn: () => api<RenderStatus>(renderStatusPath(clip.id, render!.id)),
    enabled: !!render,
    retry: false,
    refetchInterval: (query) =>
      renderPollInterval(
        query.state.data,
        (query.state.error as ApiError | null)?.status,
      ),
  })

  const cancelMutation = useMutation({
    mutationFn: () =>
      api<RenderStatus>(cancelRenderPath(clip.id, render!.id), { method: "POST" }),
    onSuccess: (result) => {
      if (render?.id) {
        settledRenderIdsRef.current.add(render.id)
        if (initiatedRenderIdRef.current === render.id) {
          initiatedRenderIdRef.current = null
        }
      }
      client.setQueryData(["clip-editor", clip.id, "render", render?.id], result)
      settleEditorRenderCache(client, {
        clipId: clip.id,
        renderId: render?.id,
        outcome: "cancelled",
        mode: result.mode,
        userId: user?.id,
      })
      void client.invalidateQueries({ queryKey: editorRendersKey })
      void client.invalidateQueries({ queryKey: ["clip-editor", clip.id] })
    },
  })

  const renderState = status.data?.status
  const renderProgress =
    status.data?.progress ??
    (render?.id === data.activeRender?.renderId ? data.activeRender?.progress : undefined)
  const stageText = renderProgress
    ? ((t.stages as Record<string, string>)[renderProgress.stage] ?? renderProgress.stage)
    : ""
  const statusLost = (status.error as ApiError | null)?.status === 404
  const rendering =
    mutation.isPending ||
    (!!render && !statusLost && (!renderState || renderState === "rendering"))

  useEffect(() => {
    if (!render || renderState !== "failed") return
    settledRenderIdsRef.current.add(render.id)
    const cancelled = isCancelledRenderError(status.data?.error)
    const mode = status.data?.mode ?? lastAttemptMode
    settleEditorRenderCache(client, {
      clipId: clip.id,
      renderId: render.id,
      outcome: cancelled ? "cancelled" : "failed",
      mode,
      error: status.data?.error,
      pendingSettings:
        status.data?.pendingSettings ??
        (mode === "new" ? (copyDraftSettings ?? undefined) : undefined),
      userId: user?.id,
    })
    void client.invalidateQueries({ queryKey: editorRendersKey })
    void client.invalidateQueries({ queryKey: ["clip-editor", clip.id] })
  }, [
    clip.id,
    client,
    copyDraftSettings,
    editorRendersKey,
    lastAttemptMode,
    render,
    renderState,
    status.data?.error,
    status.data?.mode,
    status.data?.pendingSettings,
    user?.id,
  ])

  useEffect(() => {
    if (!render || (renderState !== "done" && !statusLost)) return
    const settledId = render.id
    settledRenderIdsRef.current.add(settledId)
    settleEditorRenderCache(client, {
      clipId: clip.id,
      renderId: settledId,
      outcome: statusLost ? "lost" : "done",
      mode: status.data?.mode ?? lastAttemptMode,
      userId: user?.id,
      removeStatusQuery: true,
    })
    // Invalidate every cached clip query (incl. posters) so an overwrite shows the new render.
    void client.invalidateQueries()
    if (statusLost) return
    const navTarget = shouldAutoNavigateFinishedRender({
      renderId: settledId,
      initiatedRenderId: initiatedRenderIdRef.current,
      outputClipId: status.data?.clipId,
      sourceClipId: clip.id,
    })
    initiatedRenderIdRef.current = null
    setCopyDraftSettings(null)
    if (!navTarget) {
      setRender(null)
      return
    }
    toast.success(t.clipEditorSavedToast, { id: settledId })
    if (navTarget.kind === "edit-copy")
      void navigate({ to: "/clips/$clipId/edit", params: { clipId: navTarget.clipId } })
    else void navigate({ to: "/clips" })
  }, [
    render,
    renderState,
    statusLost,
    status.data?.clipId,
    status.data?.mode,
    lastAttemptMode,
    clip.id,
    client,
    navigate,
    t.clipEditorSavedToast,
    user?.id,
  ])

  const needsOriginalSource = needsOriginalSourceClip(clip)
  const trimValid = validTrim(s.start, s.end)
  const [committedSourceRequest, setCommittedSourceRequest] = useState<EditorSourceRequestPlan>(() =>
    resolveEditorSourceRequestPlan(
      hydratedSettings.start,
      hydratedSettings.end,
      hydratedSettings.primarySegments,
    ),
  )
  const defaultDataSourcePlan = useMemo(
    () =>
      resolveEditorSourceRequestPlan(
        data.settings.start,
        data.settings.end,
        data.settings.primarySegments,
      ),
    [data.settings.end, data.settings.primarySegments, data.settings.start],
  )
  const [secondaryQueue, setSecondaryQueue] = useState<SecondarySourceRangeParam[]>([])
  const [lastSecondaryRange, setLastSecondaryRange] = useState<SecondarySourceRangeParam | null>(null)
  const [secondaryFailures, setSecondaryFailures] = useState<Record<string, SecondaryPrepFailure>>({})
  const pendingSecondaryRange = secondaryQueue[0]
  const committedSecondaryRange = pendingSecondaryRange ?? lastSecondaryRange
  const committedRangeKey = committedSourceRequest.rangeKey
  const hasRemoteSecondary = Object.values(data.secondarySources ?? {}).some((source) => source.prep)
  const rangeQueryEnabled =
    (needsOriginalSource || hasRemoteSecondary || Boolean(committedSecondaryRange)) &&
    validTrim(committedSourceRequest.start, committedSourceRequest.end)
  const sourceRangeQuery = useQuery({
    queryKey: editorSourceKey(clip.id, committedRangeKey, committedSecondaryRange),
    queryFn: ({ signal }) =>
      api<EditorData>(
        editorSourcePlanQueryPath(
          clip.id,
          committedSourceRequest,
          committedSecondaryRange,
        ),
        { signal },
      ),
    enabled: rangeQueryEnabled,
    initialData: !committedSecondaryRange &&
      committedRangeKey === defaultDataSourcePlan.rangeKey
        ? data : undefined,
    staleTime: Infinity,
    placeholderData: (prev) => prev,
    refetchInterval: (state) =>
      state.state.data?.sourcePrep?.status === "preparing" ||
      state.state.data?.captionSourceStatus === "preparing" ||
      hasPreparingSecondary(state.state.data)
        ? 2000
        : false,
  })
  const latestSourceFields = rangeQueryEnabled ? (sourceRangeQuery.data ?? data) : data
  const [retainedFilmstrip, setRetainedFilmstrip] = useState<EditorFilmstripSources | null>(
    () => data.filmstrip ?? null,
  )
  useEffect(() => {
    const next = latestSourceFields.filmstrip ?? data.filmstrip
    if (!next) return
    setRetainedFilmstrip((prev) => ({
      primary: next.primary ?? prev?.primary,
      secondary: { ...(prev?.secondary ?? {}), ...(next.secondary ?? {}) },
    }))
  }, [data.filmstrip, latestSourceFields.filmstrip])
  const effectiveFilmstrip = useMemo(() => {
    const raw = latestSourceFields.filmstrip ?? data.filmstrip ?? retainedFilmstrip ?? null
    if (!raw?.secondary || !splitScreen?.clips?.length) return raw
    const filteredSecondary: NonNullable<EditorFilmstripSources["secondary"]> = {}
    for (const [clipId, strip] of Object.entries(raw.secondary)) {
      const currentClip = splitScreen.clips.find((c) => c.id === clipId)
      if (
        currentClip &&
        initialClipIdentities.get(clipId) === secondaryClipSourceIdentity(currentClip)
      ) {
        filteredSecondary[clipId] = strip
      }
    }
    return { ...raw, secondary: filteredSecondary }
  }, [
    data.filmstrip,
    initialClipIdentities,
    latestSourceFields.filmstrip,
    retainedFilmstrip,
    splitScreen?.clips,
  ])

  const [localPreparedCaptions, setLocalPreparedCaptions] = useState<EditorCaptionSource | null>(null)
  const captionSource = useMemo<EditorCaptionSource | null>(() => {
    const span = (src?: EditorCaptionSource | null) =>
      src ? src.coveredRanges.reduce((acc, r) => acc + Math.max(0, r.endSec - r.startSec), 0) : -1
    const candidates = [
      localPreparedCaptions,
      rangeQueryEnabled ? (sourceRangeQuery.data?.captionCues ?? null) : null,
      data.captionCues ?? null,
    ].filter((item): item is EditorCaptionSource => item != null)
    if (candidates.length === 0) return null
    return candidates.reduce((best, cur) => (span(cur) >= span(best) ? cur : best))
  }, [data.captionCues, localPreparedCaptions, rangeQueryEnabled, sourceRangeQuery.data?.captionCues])
  const [captionsPreparePending, setCaptionsPreparePending] = useState(false)
  const captionSourceStatus: EditorCaptionSourceStatus | null =
    captionsPreparePending ||
    data.captionSourceStatus === "preparing" ||
    (rangeQueryEnabled && sourceRangeQuery.data?.captionSourceStatus === "preparing")
      ? "preparing"
      : rangeQueryEnabled
        ? (sourceRangeQuery.data?.captionSourceStatus ?? data.captionSourceStatus ?? null)
        : (data.captionSourceStatus ?? null)

  const prepareCaptionsMutation = useMutation({
    mutationFn: () =>
      api<{ status: EditorCaptionSourceStatus; captionCues?: EditorCaptionSource; code?: string }>(
        `/clips/${encodeURIComponent(clip.id)}/editor/caption-cues/prepare`,
        {
          method: "POST",
          body: JSON.stringify({ ranges: resolvedPrimarySegments }),
        },
      ),
    onMutate: () => setCaptionsPreparePending(true),
    onSuccess: (res) => {
      if (res.captionCues) {
        setLocalPreparedCaptions(res.captionCues)
      }
      void client.invalidateQueries({ queryKey: ["clip-editor", clip.id] })
      if (rangeQueryEnabled) {
        void sourceRangeQuery.refetch()
      }
    },
    onSettled: () => setCaptionsPreparePending(false),
  })

  const projectedCaptions = useMemo(
    () => projectCaptionInstances(captionSource, s.captionCueEdits, resolvedPrimarySegments, true),
    [captionSource, s.captionCueEdits, resolvedPrimarySegments],
  )
  const uncoveredCaptionRanges = useMemo(
    () =>
      captionSource
        ? uncoveredPrimaryRanges(resolvedPrimarySegments, captionSource.coveredRanges)
        : resolvedPrimarySegments,
    [captionSource, resolvedPrimarySegments],
  )
  const currentOutputFrame = Math.min(totalOutFrames, Math.max(0, secToFrame(cursor)))
  const activeCaption = useMemo(
    () =>
      s.captions && captionSource
        ? resolveActiveCaptionAtFrame(projectedCaptions, currentOutputFrame)
        : null,
    [captionSource, currentOutputFrame, projectedCaptions, s.captions],
  )
  const [retainedSources, setRetainedSources] = useState<EditorSourceFields>(() =>
    retainEditorSourcePreviews({}, data),
  )
  const requestedSecondaryId = committedSecondaryRange?.clipId
  useEffect(() => {
    if (!sourceRangeQuery.isPlaceholderData) {
      setRetainedSources((previous) => retainEditorSourcePreviews(previous, latestSourceFields, requestedSecondaryId))
    }
  }, [latestSourceFields, requestedSecondaryId, sourceRangeQuery.isPlaceholderData])
  const sourceFields = useMemo(() => sourceRangeQuery.isPlaceholderData
    ? retainedSources
    : retainEditorSourcePreviews(retainedSources, latestSourceFields, requestedSecondaryId),
  [latestSourceFields, requestedSecondaryId, retainedSources, sourceRangeQuery.isPlaceholderData])
  const sourcePrep = latestSourceFields.sourcePrep
  const activeSegmentMap = useMemo(
    () => resolveActiveSourceSegmentMap(sourceFields),
    [sourceFields],
  )
  const offset = activeSegmentMap
    ? 0
    : sourceFields.sourceTimelineOffset ??
      (sourceFields.sourceUrl ? 0 : clip.startSec)
  const committedRequestSegments =
    committedSourceRequest.kind === "segments"
      ? committedSourceRequest.segments
      : undefined
  const previewReady = originalPreviewReady({
    sourceUrl: sourceFields.sourceUrl,
    sourcePrep: sourceFields.sourcePrep,
    sourceSegmentMap: activeSegmentMap,
    trimStart: committedSourceRequest.start,
    trimEnd: committedSourceRequest.end,
    segments: committedRequestSegments,
    offset,
    duration,
  })
  const availableRawSource =
    Boolean(sourceFields.sourceUrl) &&
    sourceFields.sourcePrep?.status !== "failed" &&
    sourceFields.sourcePrep?.status !== "unavailable"
  const rawSourceReady = (previewReady || availableRawSource) && sourceFields.sourceUrl !== brokenRawSource
  const hasPlayableSource = availableRawSource && sourceFields.sourceUrl !== brokenRawSource
  const canvasEditRequested = Boolean(
    canvasEditing && rawSourceReady && timelineMode !== "motion",
  )
  const canvasEditActive = Boolean(layeredCrop && canvasEditRequested)
  const blockRenderedFallback =
    !layeredCrop && (Boolean(layout) || showSplitPreview) && !rawSourceReady
  const isCompositionMode = Boolean(
    !canvasEditRequested &&
    needsCompositionPreview &&
      compositionPreview?.status === "ready" &&
      compositionPreview.url,
  )
  const isSavedFallbackMode =
    !isCompositionMode && !rawSourceReady && (Boolean(layeredCrop) || !sourceFields.sourceUrl)
  const sourceVideoSrc = isCompositionMode && compositionPreview?.status === "ready"
    ? apiUrl(compositionPreview.url)
    : rawSourceReady
      ? apiUrl(sourceFields.sourceUrl!)
      : blockRenderedFallback
        ? undefined
        : sourceFields.sourceUrl && !isSavedFallbackMode
          ? apiUrl(sourceFields.sourceUrl)
          : clipStreamUrl(clip.id, clip.editorRevision)
  const activeMotionSample = useMemo(
    () =>
      isSavedFallbackMode
        ? null
        : evaluateMotionAtFrame(s.motionSegments, currentOutputFrame),
    [currentOutputFrame, isSavedFallbackMode, s.motionSegments],
  )
  const isExpandingSource =
    hasPlayableSource &&
    (sourceRangeQuery.isPlaceholderData ||
      sourcePrep?.status === "preparing" ||
      hasPreparingSecondary(latestSourceFields))
  const mergedSecondarySources = useMemo(() => {
    const saved = sourceFields.secondarySources ?? {}
    const out: Record<string, SecondarySourcePreview> = {}
    for (const c of splitScreen?.clips ?? []) {
      if (draftSecondarySources[c.id]) {
        out[c.id] = draftSecondarySources[c.id]
      } else if (
        saved[c.id] &&
        initialClipIdentities.get(c.id) === secondaryClipSourceIdentity(c)
      ) {
        out[c.id] = saved[c.id]
      }
    }
    return out
  }, [draftSecondarySources, initialClipIdentities, sourceFields.secondarySources, splitScreen?.clips])
  const secondarySource = activeSecondaryClip
    ? (mergedSecondarySources[activeSecondaryClip.id] ?? null)
    : null
  useEffect(() => {
    if (!pendingSecondaryRange || sourceRangeQuery.isPlaceholderData || sourceRangeQuery.isFetching) return
    const { clipId } = pendingSecondaryRange
    const prep = sourceRangeQuery.data?.secondarySources?.[clipId]?.prep
    if (prep?.status === "preparing" || (!sourceRangeQuery.data && !sourceRangeQuery.isError)) return
    setSecondaryFailures((previous) => {
      const next = { ...previous }
      if (prep?.status === "ready" && !sourceRangeQuery.isError) {
        delete next[clipId]
      } else {
        next[clipId] = {
          range: pendingSecondaryRange,
          errorCode: prep?.errorCode,
          error: prep?.error ?? sourceRangeQuery.error?.message,
        }
      }
      return next
    })
    setLastSecondaryRange(pendingSecondaryRange)
    setSecondaryQueue((queue) => queue[0] === pendingSecondaryRange
      ? queue.slice(1).filter((range) => !secondaryRangeCovered(range, mergedSecondarySources[range.clipId]))
      : queue)
  }, [
    pendingSecondaryRange, mergedSecondarySources, sourceRangeQuery.data, sourceRangeQuery.error,
    sourceRangeQuery.isError, sourceRangeQuery.isFetching, sourceRangeQuery.isPlaceholderData,
  ])
  const failedSecondaryExpansion = Object.values(secondaryFailures).find(
    ({ range }) => !secondaryQueue.some((pending) => pending.clipId === range.clipId),
  )
  const hookDisplayMode = resolveEditorHookDisplayMode(s.hookDisplayMode)
  const hookOverlayDuration = normalizeHookOverlayDuration(s.hookOverlayDuration)
  const hookOverlayPosition = s.hookOverlayPosition ?? "top"
  const [hookPlaybackMs, setHookPlaybackMs] = useState(0)
  useEffect(() => {
    if (!showHookPreview || !playing) return
    const media = video.current
    if (!media) return
    const readMs = () => {
      if (isCompositionMode || isSavedFallbackMode) {
        return Math.max(0, media.currentTime * 1000)
      }
      const absSec = mapProxySecToSourceSec(activeSegmentMap, offset, media.currentTime)
      const rel = primarySourceToOutput(resolvedPrimarySegments, absSec).outTime
      return Math.max(0, rel * 1000)
    }
    setHookPlaybackMs(readMs())
    let frame = 0
    let last = 0
    const tick = (now: number) => {
      if (now - last >= 33) {
        last = now
        setHookPlaybackMs(readMs())
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [activeSegmentMap, isCompositionMode, isSavedFallbackMode, offset, playing, resolvedPrimarySegments, showHookPreview])
  const hookMotion = useHookMotion(
    parseHookMotion(s.hookMotion),
    showHookPreview && Boolean(s.hookBanner),
    (next) => patch({ hookMotion: next }),
    playing ? hookPlaybackMs : Math.max(0, cursor * 1000),
    { displayMode: hookDisplayMode, overlayDuration: hookOverlayDuration },
  )
  const microPromptPreviewText = s.microPrompt?.enabled
    ? resolveMicroPromptText(s.microPrompt, language === "id" ? "id" : "en")
    : null
  const sourcePrepMutation = useMutation({
    mutationFn: () =>
      api<{ status: string; rangeKey: string; error?: string }>(
        `/clips/${encodeURIComponent(clip.id)}/editor/source/retry`,
        {
          method: "POST",
          body: JSON.stringify(editorSourceRetryBody(committedSourceRequest)),
        },
      ),
    onSuccess: () => {
      void sourceRangeQuery.refetch()
    },
  })

  const secondaryPrepMutation = useMutation({
    mutationFn: async (secondaryClipId: string) => {
      const range = secondaryFailures[secondaryClipId]?.range ??
        (committedSecondaryRange?.clipId === secondaryClipId ? committedSecondaryRange : null)
      await api<{ status: string; rangeKey?: string; error?: string }>(
        `/clips/${encodeURIComponent(clip.id)}/editor/source/retry`,
        {
          method: "POST",
          body: JSON.stringify({
            secondaryClipId,
            ...(range ? { start: range.start, end: range.end } : {}),
          }),
        },
      )
      return range
    },
    onSuccess: (range) => {
      if (!range) {
        void sourceRangeQuery.refetch()
        return
      }
      void client.invalidateQueries({
        queryKey: editorSourceKey(clip.id, committedRangeKey, range),
        exact: true,
        refetchType: "none",
      })
      setSecondaryQueue((queue) => [range, ...queue.filter((pending) => pending.clipId !== range.clipId)])
      if (secondarySourceRangeKey(range) === secondarySourceRangeKey(committedSecondaryRange)) {
        void sourceRangeQuery.refetch()
      }
    },
  })

  const commitSourceRange = useCallback(
    (
      nextStart: number,
      nextEnd: number,
      nextSegments?: readonly MediaCutSegment[] | null,
    ) => {
      if (!needsOriginalSource) return
      if (!validTrim(nextStart, nextEnd)) return
      const cuts = resolvePrimarySegments(
        nextStart,
        nextEnd,
        nextSegments !== undefined
          ? (nextSegments ? [...nextSegments] : undefined)
          : (s.primarySegments ?? undefined),
      )
      if (
        isRangeCoveredBySource({
          sourceUrl: sourceFields.sourceUrl,
          sourcePrep: sourceFields.sourcePrep,
          sourceSegmentMap: activeSegmentMap,
          offset,
          duration,
          trimStart: nextStart,
          trimEnd: nextEnd,
          segments: cuts,
          sourceDurationSec: clip.primarySource?.durationSec,
        })
      ) {
        return
      }
      const nextPlan = resolveEditorSourceRequestPlan(nextStart, nextEnd, cuts)
      setCommittedSourceRequest((prev) =>
        prev.rangeKey === nextPlan.rangeKey ? prev : nextPlan,
      )
    },
    [
      activeSegmentMap,
      clip.primarySource?.durationSec,
      duration,
      needsOriginalSource,
      offset,
      s.primarySegments,
      sourceFields.sourcePrep,
      sourceFields.sourceUrl,
    ],
  )

  const commitSecondaryCoverage = useCallback(
    (segments: SplitScreenSegment[], outputDuration = activeSecondaryDuration) => {
      const ranges = uncoveredSecondarySourceRanges(
        segments,
        splitScreen?.clips ?? [],
        outputDuration,
        mergedSecondarySources,
        {
          syncOffsetSec: activePartSyncOffset,
          loopSecondary: activePartLoop,
        },
      )
      const failed = (range: SecondarySourceRangeParam) =>
        secondarySourceRangeKey(secondaryFailures[range.clipId]?.range) === secondarySourceRangeKey(range)
      setSecondaryFailures(Object.fromEntries(ranges.filter(failed)
        .map(({ clipId }) => [clipId, secondaryFailures[clipId]])))
      setSecondaryQueue(ranges.filter((range) => !failed(range)))
    },
    [
      activePartLoop,
      activePartSyncOffset,
      activeSecondaryDuration,
      mergedSecondarySources,
      secondaryFailures,
      splitScreen?.clips,
    ],
  )
  const checkedSavedSecondaryCoverage = useRef(false)
  useEffect(() => {
    if (
      checkedSavedSecondaryCoverage.current ||
      !showSplitPreview ||
      (!data.settings.splitTimeline?.length &&
        !persistedResolvedSplitTimeline?.length &&
        !activeSplitParts?.length)
    ) {
      return
    }
    checkedSavedSecondaryCoverage.current = true
    commitSecondaryCoverage(resolvedSecondarySegments, activeSecondaryDuration)
  }, [
    activeSecondaryDuration,
    activeSplitParts,
    commitSecondaryCoverage,
    data.settings.splitTimeline,
    persistedResolvedSplitTimeline,
    resolvedSecondarySegments,
    showSplitPreview,
  ])

  const seek = useCallback(
    (targetOutSec: number, overridePrimarySegments?: MediaCutSegment[]) => {
      const segs = overridePrimarySegments ?? resolvedPrimarySegments
      const outDur = overridePrimarySegments ? primaryOutputDuration(segs) : totalOutDuration
      const outFrames = overridePrimarySegments
        ? Math.max(6, buildPrimaryTimelineMap(segs).totalFrames)
        : totalOutFrames
      const clampedOut = Math.max(0, Math.min(outDur, Number.isFinite(targetOutSec) ? targetOutSec : 0))
      seekGenRef.current += 1
      if (video.current) {
        if (isCompositionMode || isSavedFallbackMode) {
          const mediaDur = Number.isFinite(video.current.duration) && video.current.duration > 0
            ? video.current.duration
            : outDur
          video.current.currentTime = Math.max(0, Math.min(mediaDur - 0.001, clampedOut))
        } else {
          const frame = Math.min(outFrames, Math.max(0, secToFrame(clampedOut)))
          const mapped = outputFrameToSource(segs, frame)
          video.current.currentTime = mapSourceSecToProxySec(
            activeSegmentMap,
            offset,
            mapped.sourceTime,
          )
        }
      }
      setCursor(clampedOut)
    },
    [
      activeSegmentMap,
      isCompositionMode,
      isSavedFallbackMode,
      offset,
      resolvedPrimarySegments,
      totalOutDuration,
      totalOutFrames,
    ],
  )

  // Unified primary 30fps gap-skipping playback clock for all non-split layouts (source & composition modes).
  useEffect(() => {
    if (showSplitPreview || isSavedFallbackMode) return
    const media = video.current
    if (!media) return

    let rafId = 0
    let rvfcId: number | null = null
    let lastGapJumpGen = -1
    const videoWithRvfc = media as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number
      cancelVideoFrameCallback?: (id: number) => void
    }

    const syncClock = () => {
      if (isCompositionMode) {
        const outSec = Math.max(0, Math.min(totalOutDuration, media.currentTime))
        setCursor(outSec)
        if (!media.paused && outSec >= totalOutDuration - 0.01) {
          media.pause()
          setCursor(totalOutDuration)
          setPlaying(false)
        }
        return
      }
      if (media.playbackRate !== 1) media.playbackRate = 1
      const absSec = mapProxySecToSourceSec(activeSegmentMap, offset, media.currentTime)
      const mapped = sourceToOutputFrame(resolvedPrimarySegments, absSec)
      if (mapped.ended) {
        if (!media.paused) media.pause()
        setCursor(totalOutDuration)
        setPlaying(false)
        return
      }
      if (mapped.inGap && mapped.nextSegmentStartSource != null) {
        if (lastGapJumpGen !== seekGenRef.current) {
          lastGapJumpGen = seekGenRef.current
          seekGenRef.current += 1
          media.currentTime = mapSourceSecToProxySec(
            activeSegmentMap,
            offset,
            mapped.nextSegmentStartSource,
          )
        }
        setCursor(mapped.outTime)
        return
      }
      setCursor(mapped.outTime)
    }

    const scheduleNext = () => {
      if (media.paused || media.ended) return
      if (typeof videoWithRvfc.requestVideoFrameCallback === "function") {
        rvfcId = videoWithRvfc.requestVideoFrameCallback(() => {
          rvfcId = null
          syncClock()
          scheduleNext()
        })
      } else {
        rafId = window.requestAnimationFrame(() => {
          rafId = 0
          syncClock()
          scheduleNext()
        })
      }
    }

    const cancelLoops = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId)
        rafId = 0
      }
      if (rvfcId != null && typeof videoWithRvfc.cancelVideoFrameCallback === "function") {
        videoWithRvfc.cancelVideoFrameCallback(rvfcId)
        rvfcId = null
      }
    }

    const onPlay = () => {
      cancelLoops()
      syncClock()
      scheduleNext()
    }
    const onStop = () => {
      cancelLoops()
      syncClock()
    }

    media.addEventListener("play", onPlay)
    media.addEventListener("pause", onStop)
    media.addEventListener("ended", onStop)
    media.addEventListener("seeked", syncClock)
    if (!media.paused && !media.ended) onPlay()

    return () => {
      cancelLoops()
      media.removeEventListener("play", onPlay)
      media.removeEventListener("pause", onStop)
      media.removeEventListener("ended", onStop)
      media.removeEventListener("seeked", syncClock)
    }
  }, [activeSegmentMap, canvasEditActive, isCompositionMode, isSavedFallbackMode, isThreePanelSplit, offset, resolvedPrimarySegments, showSplitPreview, sourceVideoSrc, totalOutDuration])

  const togglePlay = useCallback(() => {
    const media = video.current
    if (!media || rendering) return
    if (media.paused || media.ended) {
      if (cursorRef.current >= totalOutDuration - 0.05) {
        seek(0)
      }
      void media.play().catch(() => {})
      if (showSplitPreview && !isCompositionMode && splitScreen && firstVideoClip) {
        triggerSplitSecondaryPlay({
          primary: media,
          secondary: secondaryVideo.current,
          trimStartSec: s.start,
          trimEndSec: s.end,
          primaryOffsetSec: offset,
          primarySegmentMap: activeSegmentMap,
          secondaryKind: firstVideoClip.kind,
          secondaryStartSec: firstVideoClip.startSec,
          secondarySegmentStartSec,
          secondaryEndSec: firstVideoClip.endSec,
          secondaryTimelineOffset: secondarySource?.timelineOffset,
          secondaryDurationSec: firstVideoClip.durationSec,
          syncOffsetSec: resolveSplitSyncOffset(splitScreen),
          loopSecondary: isSplitLoopSecondaryEffective(splitScreen),
          secondaryVolume: splitScreen.secondaryVolume,
          muted,
          primarySegments: resolvedPrimarySegments,
          secondarySegments: resolvedSecondarySegments,
          splitParts: activeSplitParts,
          allClips: splitScreen.clips,
          secondarySources: mergedSecondarySources,
        })
      }
    } else {
      media.pause()
      secondaryVideo.current?.pause()
    }
  }, [
    activeSegmentMap,
    firstVideoClip,
    isCompositionMode,
    mergedSecondarySources,
    muted,
    offset,
    rendering,
    resolvedPrimarySegments,
    resolvedSecondarySegments,
    s.start,
    s.end,
    secondarySegmentStartSec,
    secondarySource?.timelineOffset,
    seek,
    showSplitPreview,
    splitScreen,
    totalOutDuration,
  ])

  useEffect(() => {
    if (video.current) {
      video.current.muted = muted
    }
  }, [muted, sourceVideoSrc, showSplitPreview, canvasEditActive, isThreePanelSplit])

  const stepPlayhead = useCallback(
    (delta: number) => {
      const nextFrame = Math.max(
        0,
        Math.min(totalOutFrames, Math.round((cursorRef.current + delta) * TIMELINE_FPS)),
      )
      seek(nextFrame / TIMELINE_FPS)
    },
    [seek, totalOutFrames],
  )

  const captureHistorySnapshot = useCallback(
    (): EditorHistorySnapshot => ({
      start: s.start,
      end: s.end,
      primarySegments: s.primarySegments,
      splitTimeline: s.splitTimeline,
      splitParts: s.splitParts,
      splitScreen: s.splitScreen,
      resolvedSplitTimeline: s.resolvedSplitTimeline,
      captionCueEdits: s.captionCueEdits,
      motionSegments: s.motionSegments,
      selectedTrack,
      selectedSegmentIndex,
      selectedCueId: selectedCueInstanceId,
      selectedMotionId,
      cursor: cursorRef.current,
    }),
    [
      s.captionCueEdits,
      s.end,
      s.motionSegments,
      s.primarySegments,
      s.resolvedSplitTimeline,
      s.splitParts,
      s.splitScreen,
      s.splitTimeline,
      s.start,
      selectedCueInstanceId,
      selectedMotionId,
      selectedSegmentIndex,
      selectedTrack,
    ],
  )

  const pushHistory = useCallback(
    (before?: EditorHistorySnapshot, after?: EditorHistorySnapshot) => {
      const snap = before ?? captureHistorySnapshot()
      setHistory((prev) => pushHistorySnapshot(prev, snap, after))
    },
    [captureHistorySnapshot],
  )

  const beginTrackEdit = useCallback(() => {
    dragBeforeSnapshotRef.current = captureHistorySnapshot()
  }, [captureHistorySnapshot])

  const cancelTrackEdit = useCallback(() => {
    const before = dragBeforeSnapshotRef.current
    dragBeforeSnapshotRef.current = null
    if (before) {
      patch({
        start: before.start,
        end: before.end,
        primarySegments: before.primarySegments,
        motionSegments: before.motionSegments,
        splitTimeline: before.splitTimeline,
        splitParts: before.splitParts,
      })
    }
  }, [patch])

  const applyPrimarySegments = useCallback(
    (
      next: { segments: MediaCutSegment[]; start: number; end: number },
      commit: boolean,
      options?: {
        skipReflow?: boolean
        historyBefore?: EditorHistorySnapshot
      },
    ) => {
      const normalized =
        next.segments.length === 1
          ? initialSettings.primarySegments
            ? null
            : undefined
          : next.segments
      const nextMotion = options?.skipReflow
        ? s.motionSegments
        : s.motionSegments
          ? reflowMotionSegments(s.motionSegments, resolvedPrimarySegments, next.segments)
          : s.motionSegments
      const nextOutputDuration = primaryOutputDuration(next.segments)
      const nextSplitTimeline =
        !options?.skipReflow && showSplitPreview && splitScreen && !activeSplitParts
          ? preserveSplitTimelineOnPrimaryEdit({
              rawSplitTimeline: s.splitTimeline,
              effectiveSplitTimeline,
              resolvedSecondary: resolvedSecondarySegments,
              clips: splitScreen.clips,
              prevDurationSec: totalOutDuration,
              nextDurationSec: nextOutputDuration,
              loopSecondary: isSplitLoopSecondaryEffective(splitScreen),
              syncOffsetSec: resolveSplitSyncOffset(splitScreen),
              trimChanged:
                next.start !== data.settings.start || next.end !== data.settings.end,
            })
          : s.splitTimeline

      let nextSplitParts = s.splitParts
      if (!options?.skipReflow && activeSplitParts) {
        const remapped = remapSplitPartsAfterPrimaryEdit({
          previousPrimarySegments: resolvedPrimarySegments,
          nextPrimarySegments: next.segments,
          previousSplitParts: activeSplitParts,
          clips: splitScreen?.clips ?? [],
        })
        setAmbiguousCutIndices(remapped.ambiguousCutIndices)
        if (remapped.ambiguousCutIndices.length === 0) {
          nextSplitParts = remapped.splitParts.length > 0 ? remapped.splitParts : null
        }
      }

      if (commit && (options?.historyBefore || dragBeforeSnapshotRef.current)) {
        const before = options?.historyBefore ?? dragBeforeSnapshotRef.current!
        dragBeforeSnapshotRef.current = null
        pushHistory(before, {
          ...before,
          start: next.start,
          end: next.end,
          primarySegments: normalized,
          motionSegments: nextMotion,
          splitTimeline: nextSplitTimeline,
          splitParts: nextSplitParts,
        })
      }

      patch({
        start: next.start,
        end: next.end,
        primarySegments: normalized,
        ...(nextMotion !== s.motionSegments ? { motionSegments: nextMotion } : {}),
        ...(nextSplitTimeline !== s.splitTimeline ? { splitTimeline: nextSplitTimeline } : {}),
        ...(nextSplitParts !== s.splitParts ? { splitParts: nextSplitParts } : {}),
      })
      if (commit) {
        commitSourceRange(next.start, next.end, normalized)
        if (showSplitPreview && splitScreen) {
          commitSecondaryCoverage(
            resolveSecondarySegments(
              nextSplitTimeline !== undefined ? nextSplitTimeline : effectiveSplitTimeline,
              splitScreen.clips,
              nextOutputDuration,
              { loopSecondary: isSplitLoopSecondaryEffective(splitScreen) },
            ),
            nextOutputDuration,
          )
        }
      }
    },
    [
      activeSplitParts,
      commitSecondaryCoverage,
      commitSourceRange,
      data.settings.end,
      data.settings.start,
      effectiveSplitTimeline,
      initialSettings.primarySegments,
      patch,
      pushHistory,
      resolvedPrimarySegments,
      resolvedSecondarySegments,
      s.motionSegments,
      s.splitParts,
      s.splitTimeline,
      showSplitPreview,
      splitScreen,
      totalOutDuration,
    ],
  )

  const applySecondarySegments = useCallback(
    (
      next: SplitScreenSegment[],
      commit: boolean,
      options?: { historyBefore?: EditorHistorySnapshot },
    ) => {
      if (activeSplitParts && activePartLookup && activePartLookup.part.kind === "broll") {
        const nextParts: SplitPart[] = activeSplitParts.map((part, idx) =>
          idx === activePartLookup.partIndex && part.kind === "broll"
            ? { ...part, splitTimeline: next }
            : part,
        )
        if (commit && (options?.historyBefore || dragBeforeSnapshotRef.current)) {
          const before = options?.historyBefore ?? dragBeforeSnapshotRef.current!
          dragBeforeSnapshotRef.current = null
          pushHistory(before, { ...before, splitParts: nextParts, resolvedSplitTimeline: null })
        }
        patch({ splitParts: nextParts, resolvedSplitTimeline: null })
        if (commit) {
          commitSecondaryCoverage(next, activePartLookup.partDurationSec)
        }
        return
      }
      if (commit && (options?.historyBefore || dragBeforeSnapshotRef.current)) {
        const before = options?.historyBefore ?? dragBeforeSnapshotRef.current!
        dragBeforeSnapshotRef.current = null
        pushHistory(before, { ...before, splitTimeline: next, resolvedSplitTimeline: null })
      }
      patch({ splitTimeline: next, resolvedSplitTimeline: null })
      if (commit) {
        commitSecondaryCoverage(next)
      }
    },
    [activePartLookup, activeSplitParts, commitSecondaryCoverage, patch, pushHistory],
  )

  const syncOffsetSec = activePartSyncOffset
  const canSplitAtPlayhead = useMemo(() => {
    if (selectedTrack === "secondary" && showSplitPreview) {
      return (
        splitSecondaryAtOutputTime(
          resolvedSecondarySegments,
          activeSecondaryCursor,
          activePartSyncOffset,
        ) !== null
      )
    }
    return splitPrimaryAtOutputTime(resolvedPrimarySegments, cursor) !== null
  }, [
    activePartSyncOffset,
    activeSecondaryCursor,
    cursor,
    resolvedPrimarySegments,
    resolvedSecondarySegments,
    selectedTrack,
    showSplitPreview,
  ])

  const canDeleteSelected = useMemo(() => {
    if (selectedCueInstanceId) return true
    if (timelineMode === "motion" && selectedMotionId) return true
    if (selectedTrack === "secondary" && showSplitPreview) {
      return resolvedSecondarySegments.length > 1
    }
    return resolvedPrimarySegments.length > 1
  }, [
    resolvedPrimarySegments.length,
    resolvedSecondarySegments.length,
    selectedCueInstanceId,
    selectedMotionId,
    selectedTrack,
    showSplitPreview,
    timelineMode,
  ])

  const hasCuts = useMemo(() => {
    if (resolvedPrimarySegments.length > 1) return true
    if (showSplitPreview && Array.isArray(s.splitTimeline) && s.splitTimeline.length > 0) {
      if (s.splitTimeline.length > 1) return true
      const only = s.splitTimeline[0]
      if (only.sourceEndSec != null || (only.sourceStartSec ?? 0) > 0) return true
    }
    return false
  }, [resolvedPrimarySegments.length, s.splitTimeline, showSplitPreview])

  const handleSplitAtPlayhead = useCallback(() => {
    if (rendering) return
    if (selectedTrack === "secondary" && showSplitPreview) {
      const splitCursor = activePartLookup ? activePartLookup.partLocalTimeSec : cursorRef.current
      const next = splitSecondaryAtOutputTime(
        resolvedSecondarySegments,
        splitCursor,
        activePartSyncOffset,
      )
      if (!next) return
      const before = captureHistorySnapshot()
      pushHistory(before)
      applySecondarySegments(next, false)
      return
    }
    const curMapped = primaryOutputToSource(resolvedPrimarySegments, cursorRef.current)
    const next = splitPrimaryAtOutputTime(resolvedPrimarySegments, cursorRef.current)
    if (!next) return
    const before = captureHistorySnapshot()
    pushHistory(before)
    // Harmless split preserves total frames and does not restart motion windows.
    applyPrimarySegments(
      {
        segments: next,
        start: next[0].startSec,
        end: next[next.length - 1].endSec,
      },
      false,
      { skipReflow: true },
    )
    setSelectedTrack("primary")
    setSelectedSegmentIndex(Math.min(next.length - 1, curMapped.segmentIndex + 1))
  }, [
    applyPrimarySegments,
    applySecondarySegments,
    captureHistorySnapshot,
    pushHistory,
    rendering,
    resolvedPrimarySegments,
    resolvedSecondarySegments,
    selectedTrack,
    showSplitPreview,
    syncOffsetSec,
  ])

  const handleToggleCaptionHidden = useCallback(
    (instance: ProjectedCaptionInstance, hidden: boolean) => {
      if (!captionSource || rendering) return
      const cue = captionSource.cues.find((c) => c.id === instance.cueId)
      if (!cue) return
      const before = captureHistorySnapshot()
      const nextEdits = applyCaptionCueEdit(s.captionCueEdits, cue, { hidden })
      pushHistory(before, { ...before, captionCueEdits: nextEdits })
      patch({ captionCueEdits: nextEdits })
      if (hidden) setSelectedCueInstanceId(null)
    },
    [captionSource, captureHistorySnapshot, patch, pushHistory, rendering, s.captionCueEdits],
  )

  const handleApplyCaptionEdit = useCallback(
    (
      instance: ProjectedCaptionInstance,
      editPatch: { text: string; outStartSec: number; outEndSec: number },
    ) => {
      if (!captionSource || rendering) return
      const cue = captionSource.cues.find((c) => c.id === instance.cueId)
      if (!cue) return
      const segMap = primaryTimelineMap.segments[instance.primaryCutIndex]
      if (!segMap) return
      const srcStart = Math.round((segMap.startSec + (editPatch.outStartSec - segMap.outStartSec)) * 1000) / 1000
      const srcEnd = Math.round((segMap.startSec + (editPatch.outEndSec - segMap.outStartSec)) * 1000) / 1000
      const before = captureHistorySnapshot()
      const nextEdits = applyCaptionCueEdit(s.captionCueEdits, cue, {
        text: editPatch.text,
        startSec: Math.max(segMap.startSec, srcStart),
        endSec: Math.min(segMap.endSec, srcEnd),
      })
      pushHistory(before, { ...before, captionCueEdits: nextEdits })
      patch({ captionCueEdits: nextEdits })
      setSelectedCueInstanceId(null)
    },
    [
      captionSource,
      captureHistorySnapshot,
      patch,
      primaryTimelineMap.segments,
      pushHistory,
      rendering,
      s.captionCueEdits,
    ],
  )

  const handleSaveMotion = useCallback(
    (candidate: MotionSegment): boolean => {
      if (rendering) return false
      const next = upsertMotionSegment(s.motionSegments, candidate, totalOutFrames)
      if (!next) return false
      const before = captureHistorySnapshot()
      pushHistory(before, { ...before, motionSegments: next })
      patch({ motionSegments: next })
      setSelectedMotionId(candidate.id)
      return true
    },
    [captureHistorySnapshot, patch, pushHistory, rendering, s.motionSegments, totalOutFrames],
  )

  const handleRemoveMotion = useCallback(
    (id: string) => {
      if (rendering) return
      const before = captureHistorySnapshot()
      const next = removeMotionSegment(s.motionSegments, id)
      pushHistory(before, { ...before, motionSegments: next })
      patch({ motionSegments: next })
      setSelectedMotionId(null)
    },
    [captureHistorySnapshot, patch, pushHistory, rendering, s.motionSegments],
  )

  const handleDeleteSelected = useCallback(() => {
    if (rendering) return
    // Context-aware delete: caption -> hide, motion -> remove, otherwise video segment with ripple.
    if (selectedCueInstanceId) {
      const inst = projectedCaptions.find((c) => c.instanceId === selectedCueInstanceId)
      if (inst && !inst.hidden) {
        handleToggleCaptionHidden(inst, true)
      }
      return
    }
    if (timelineMode === "motion" && selectedMotionId) {
      handleRemoveMotion(selectedMotionId)
      return
    }
    if (selectedTrack === "secondary" && showSplitPreview) {
      const next = deleteSecondarySegment(
        resolvedSecondarySegments,
        selectedSegmentIndex,
        totalOutDuration,
        true,
      )
      if (!next) return
      const before = captureHistorySnapshot()
      pushHistory(before, { ...before, splitTimeline: next })
      applySecondarySegments(next, true)
      setSelectedSegmentIndex(Math.min(selectedSegmentIndex, next.length - 1))
      return
    }
    const res = deletePrimarySegment(resolvedPrimarySegments, selectedSegmentIndex)
    if (!res) return
    const before = captureHistorySnapshot()
    const oldSourceAtPlayhead = primaryOutputToSource(resolvedPrimarySegments, cursorRef.current)
    const deletedSeg = resolvedPrimarySegments[selectedSegmentIndex]
    const joinOutSec = primaryTimelineMap.segments[selectedSegmentIndex]?.outStartSec ?? 0

    applyPrimarySegments(res, true, { historyBefore: before })
    const nextIdx = Math.min(selectedSegmentIndex, res.segments.length - 1)
    setSelectedSegmentIndex(nextIdx)

    // If playhead was inside deleted footage seek to join, else map old source position to new output.
    const nextDur = primaryOutputDuration(res.segments)
    if (
      deletedSeg &&
      oldSourceAtPlayhead.sourceTime >= deletedSeg.startSec - 1e-4 &&
      oldSourceAtPlayhead.sourceTime <= deletedSeg.endSec + 1e-4
    ) {
      seek(Math.min(nextDur, joinOutSec), res.segments)
    } else {
      const remapped = primarySourceToOutput(res.segments, oldSourceAtPlayhead.sourceTime)
      seek(Math.min(nextDur, remapped.outTime), res.segments)
    }
  }, [
    applyPrimarySegments,
    applySecondarySegments,
    captureHistorySnapshot,
    handleRemoveMotion,
    handleToggleCaptionHidden,
    primaryTimelineMap.segments,
    projectedCaptions,
    pushHistory,
    rendering,
    resolvedPrimarySegments,
    resolvedSecondarySegments,
    seek,
    selectedCueInstanceId,
    selectedMotionId,
    selectedSegmentIndex,
    selectedTrack,
    showSplitPreview,
    timelineMode,
    totalOutDuration,
  ])

  const restoreHistorySnapshot = useCallback(
    (entry: EditorHistorySnapshot) => {
      const restoredPrimary = resolvePrimarySegments(
        entry.start,
        entry.end,
        entry.primarySegments,
      )
      patch({
        start: entry.start,
        end: entry.end,
        primarySegments: entry.primarySegments,
        splitTimeline: entry.splitTimeline,
        ...(entry.splitParts !== undefined ? { splitParts: entry.splitParts } : {}),
        ...(entry.splitScreen !== undefined ? { splitScreen: entry.splitScreen } : {}),
        ...(entry.resolvedSplitTimeline !== undefined
          ? { resolvedSplitTimeline: entry.resolvedSplitTimeline }
          : {}),
        captionCueEdits: entry.captionCueEdits,
        motionSegments: entry.motionSegments,
      })
      setSelectedTrack(entry.selectedTrack)
      setSelectedSegmentIndex(entry.selectedSegmentIndex)
      setSelectedCueInstanceId(entry.selectedCueId)
      setSelectedMotionId(entry.selectedMotionId)
      commitSourceRange(entry.start, entry.end, entry.primarySegments)
      if (showSplitPreview && splitScreen) {
        const restoredDur = primaryOutputDuration(restoredPrimary)
        const restoredEffective =
          entry.splitTimeline !== undefined
            ? entry.splitTimeline
            : entry.start === data.settings.start && entry.end === data.settings.end
              ? data.splitTimeline
              : undefined
        commitSecondaryCoverage(
          resolveSecondarySegments(restoredEffective, splitScreen.clips, restoredDur, {
            loopSecondary: isSplitLoopSecondaryEffective(splitScreen),
          }),
          restoredDur,
        )
      }
      seek(entry.cursor, restoredPrimary)
    },
    [
      commitSecondaryCoverage,
      commitSourceRange,
      data.settings.end,
      data.settings.start,
      data.splitTimeline,
      patch,
      seek,
      showSplitPreview,
      splitScreen,
    ],
  )

  const handleUndo = useCallback(() => {
    if (rendering) return
    const result = undoHistory(history, captureHistorySnapshot())
    if (!result) return
    setHistory(result.nextState)
    restoreHistorySnapshot(result.restored)
  }, [captureHistorySnapshot, history, rendering, restoreHistorySnapshot])

  const handleRedo = useCallback(() => {
    if (rendering) return
    const result = redoHistory(history, captureHistorySnapshot())
    if (!result) return
    setHistory(result.nextState)
    restoreHistorySnapshot(result.restored)
  }, [captureHistorySnapshot, history, rendering, restoreHistorySnapshot])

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

  const prepareDraftBrollSource = useCallback(
    async (
      clipToPrep: SplitScreenClipSource,
      context?: {
        splitTimeline?: SplitScreenSegment[] | null
        splitParts?: SplitPart[] | null
        syncOffsetSec?: number
      },
    ) => {
      if (clipToPrep.kind !== "url") {
        setDraftSecondarySources((prev) => {
          if (!(clipToPrep.id in prev)) return prev
          const next = { ...prev }
          delete next[clipToPrep.id]
          return next
        })
        setDraftBrollPrep({ status: "idle" })
        return
      }
      const gen = ++draftBrollPrepGenRef.current
      if (draftBrollPollTimerRef.current) clearTimeout(draftBrollPollTimerRef.current)
      setDraftBrollPrep({ status: "preparing", clipId: clipToPrep.id, clip: clipToPrep })

      const clipInput: WorkspacePreviewSourceClipInput = {
        id: clipToPrep.id,
        kind: clipToPrep.kind,
        ...(clipToPrep.mediaType ? { mediaType: clipToPrep.mediaType } : {}),
        ...(clipToPrep.url ? { url: clipToPrep.url } : {}),
        ...(clipToPrep.mediaId ? { mediaId: clipToPrep.mediaId } : {}),
        ...(clipToPrep.clipId ? { clipId: clipToPrep.clipId } : {}),
        ...(clipToPrep.startSec != null ? { startSec: clipToPrep.startSec } : {}),
        ...(clipToPrep.endSec != null ? { endSec: clipToPrep.endSec } : {}),
        ...(clipToPrep.durationSec != null ? { durationSec: clipToPrep.durationSec } : {}),
      }

      const pollOnce = async () => {
        if (draftBrollPrepGenRef.current !== gen) return
        try {
          const res = await api<WorkspacePreviewSourceResponse>(WORKSPACE_PREVIEW_SOURCE_PATH, {
            method: "POST",
            body: JSON.stringify({
              secondaryClips: [clipInput],
              syncOffsetSec: context?.syncOffsetSec ?? activePartSyncOffset,
              ...(context?.splitParts?.length
                ? { splitParts: context.splitParts }
                : context?.splitTimeline?.length
                  ? { splitTimeline: context.splitTimeline }
                  : {}),
            }),
          })
          if (draftBrollPrepGenRef.current !== gen) return
          const preview = res.secondarySources?.[clipToPrep.id]
          if (preview?.prep?.status === "preparing") {
            setDraftSecondarySources((prev) => ({ ...prev, [clipToPrep.id]: preview }))
            draftBrollPollTimerRef.current = setTimeout(() => void pollOnce(), 2000)
            return
          }
          if (preview?.url && preview.prep?.status !== "failed") {
            setDraftSecondarySources((prev) => ({ ...prev, [clipToPrep.id]: preview }))
            setDraftBrollPrep({ status: "idle" })
            return
          }
          setDraftBrollPrep({
            status: "error",
            clipId: clipToPrep.id,
            clip: clipToPrep,
            message: t.editorBrollDraftError,
          })
        } catch (err) {
          if (draftBrollPrepGenRef.current !== gen) return
          setDraftBrollPrep({
            status: "error",
            clipId: clipToPrep.id,
            clip: clipToPrep,
            message: err instanceof Error && err.message ? err.message : t.editorBrollDraftError,
          })
        }
      }

      await pollOnce()
    },
    [activePartSyncOffset, t.editorBrollDraftError],
  )

  const handleSaveEditorBrollClip = useCallback(
    (savedClip: SplitScreenClipSource) => {
      if (!brollDialog || !splitScreen) return
      const before = captureHistorySnapshot()
      if (brollDialog.mode === "replace" && brollDialog.targetClipId) {
        const res = replaceEditorBrollClip({
          splitScreen,
          splitTimeline: s.splitTimeline,
          splitParts: s.splitParts,
          resolvedSplitTimeline: persistedResolvedSplitTimeline,
          targetClipId: brollDialog.targetClipId,
          replacementClip: savedClip,
        })
        pushHistory(before, {
          ...before,
          splitScreen: res.splitScreen,
          splitTimeline: res.splitTimeline,
          splitParts: res.splitParts,
          resolvedSplitTimeline: res.resolvedSplitTimeline,
        })
        patch({
          splitScreen: res.splitScreen,
          splitTimeline: res.splitTimeline,
          ...(res.splitParts !== undefined ? { splitParts: res.splitParts } : {}),
          resolvedSplitTimeline: res.resolvedSplitTimeline,
        })
        const keptClip = { ...savedClip, id: brollDialog.targetClipId }
        void prepareDraftBrollSource(keptClip, {
          splitTimeline: res.splitTimeline,
          splitParts: res.splitParts,
          syncOffsetSec: activePartSyncOffset,
        })
        return
      }
      const res = addEditorBrollClip({
        splitScreen,
        splitTimeline: s.splitTimeline,
        splitParts: s.splitParts,
        resolvedSecondary: resolvedSecondarySegments,
        newClip: savedClip,
        activePartIndex: activePartLookup?.partIndex ?? null,
        activePartDurationSec: activeSecondaryDuration,
        activeSegmentIndex: activeSecondarySegmentIndex,
        totalOutDurationSec: totalOutDuration,
      })
      pushHistory(before, {
        ...before,
        splitScreen: res.splitScreen,
        splitTimeline: res.splitTimeline,
        splitParts: res.splitParts,
        resolvedSplitTimeline: res.resolvedSplitTimeline,
      })
      patch({
        splitScreen: res.splitScreen,
        splitTimeline: res.splitTimeline,
        ...(res.splitParts !== undefined ? { splitParts: res.splitParts } : {}),
        resolvedSplitTimeline: res.resolvedSplitTimeline,
      })
      setSelectedTrack("secondary")
      setSelectedSegmentIndex(res.selectedSegmentIndex)
      void prepareDraftBrollSource(savedClip, {
        splitTimeline: res.splitTimeline,
        splitParts: res.splitParts,
        syncOffsetSec: activePartSyncOffset,
      })
    },
    [
      activePartLookup?.partIndex,
      activePartSyncOffset,
      activeSecondaryDuration,
      activeSecondarySegmentIndex,
      brollDialog,
      captureHistorySnapshot,
      patch,
      persistedResolvedSplitTimeline,
      prepareDraftBrollSource,
      pushHistory,
      resolvedSecondarySegments,
      s.splitParts,
      s.splitTimeline,
      splitScreen,
      totalOutDuration,
    ],
  )

  const handleChangeSecondarySegmentClip = useCallback(
    (nextClipId: string) => {
      if (activeSecondarySegmentIndex < 0) return
      const current = resolvedSecondarySegments[activeSecondarySegmentIndex]
      if (!current || current.clipId === nextClipId) return
      const before = captureHistorySnapshot()
      const next = resolvedSecondarySegments.map((seg, idx) => {
        if (idx !== activeSecondarySegmentIndex) return seg
        const { sourceEndSec: _prevEnd, ...rest } = seg
        return { ...rest, clipId: nextClipId, sourceStartSec: 0 }
      })
      setSelectedTrack("secondary")
      setSelectedSegmentIndex(activeSecondarySegmentIndex)
      applySecondarySegments(next, true, { historyBefore: before })
    },
    [
      activeSecondarySegmentIndex,
      applySecondarySegments,
      captureHistorySnapshot,
      resolvedSecondarySegments,
    ],
  )

  const handleResetCuts = useCallback(() => {
    if (rendering) return
    const before = captureHistorySnapshot()
    pushHistory(before)
    const startedUncut =
      initialSettings.primarySegments == null && initialSettings.splitTimeline == null
    patch({
      start: initialSettings.start,
      end: initialSettings.end,
      primarySegments: startedUncut ? undefined : null,
      splitTimeline: startedUncut ? undefined : null,
      splitParts: initialSettings.splitParts ?? (s.splitParts ? null : undefined),
    })
    setAmbiguousCutIndices([])
    setSelectedSegmentIndex(0)
    setSecondaryQueue([])
    setLastSecondaryRange(null)
    setSecondaryFailures({})
    setDraftSecondarySources({})
    setDraftBrollPrep({ status: "idle" })
    commitSourceRange(initialSettings.start, initialSettings.end, null)
    seek(0)
  }, [
    captureHistorySnapshot,
    commitSourceRange,
    initialSettings.end,
    initialSettings.primarySegments,
    initialSettings.splitTimeline,
    initialSettings.start,
    patch,
    pushHistory,
    rendering,
    seek,
  ])

  const maxSecondaryDurationByClipId = useMemo(() => {
    const map: Record<string, number> = {}
    for (const c of splitScreen?.clips ?? []) {
      const startSec = typeof c.startSec === "number" && Number.isFinite(c.startSec) ? Math.max(0, c.startSec) : 0
      if (typeof c.endSec === "number" && Number.isFinite(c.endSec) && c.endSec > startSec) {
        map[c.id] = Math.round((c.endSec - startSec) * 1000) / 1000
      } else if (typeof c.durationSec === "number" && Number.isFinite(c.durationSec) && c.durationSec > 0) {
        map[c.id] = c.durationSec
      }
    }
    return map
  }, [splitScreen?.clips])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || rendering || confirmOverwrite) return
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
      const mod = event.metaKey || event.ctrlKey
      if (mod && !event.altKey) {
        const lower = event.key.toLowerCase()
        if (lower === "z" && !event.shiftKey) {
          if (history.past.length > 0) {
            event.preventDefault()
            handleUndo()
          }
          return
        }
        if ((lower === "z" && event.shiftKey) || lower === "y") {
          if (history.future.length > 0) {
            event.preventDefault()
            handleRedo()
          }
          return
        }
        return
      }
      if (event.altKey) return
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
      } else if (event.key === "Delete" || event.key === "Backspace") {
        if (
          target?.closest(
            "button, a, [role='button'], [role='tab'], [role='switch'], [role='slider']",
          )
        ) {
          return
        }
        if (canDeleteSelected) {
          event.preventDefault()
          handleDeleteSelected()
        }
      } else if (event.key === "i" || event.key === "I" || event.key === "o" || event.key === "O") {
        event.preventDefault()
        const edge = event.key === "i" || event.key === "I" ? "start" : "end"
        if (selectedTrack === "secondary" && showSplitPreview && resolvedSecondarySegments.length > 0) {
          const idx = Math.min(Math.max(0, selectedSegmentIndex), resolvedSecondarySegments.length - 1)
          const seg = resolvedSecondarySegments[idx]
          if (!seg) return
          const bTrackTime = cursorRef.current - syncOffsetSec
          const delta = Math.round((bTrackTime - (edge === "start" ? seg.atStart : seg.atEnd)) * 10) / 10
          const before = captureHistorySnapshot()
          const next = trimSecondarySegment(
            resolvedSecondarySegments,
            idx,
            edge,
            delta,
            totalOutDuration,
            maxSecondaryDurationByClipId[seg.clipId],
          )
          if (next === resolvedSecondarySegments) return
          applySecondarySegments(next, false)
          if (shortcutCommitTimerRef.current) clearTimeout(shortcutCommitTimerRef.current)
          shortcutCommitTimerRef.current = setTimeout(() => {
            applySecondarySegments(next, true, { historyBefore: before })
          }, SHORTCUT_COMMIT_DEBOUNCE_MS)
          return
        }
        const mapped = primaryOutputToSource(resolvedPrimarySegments, cursorRef.current)
        const idx = Math.min(Math.max(0, selectedSegmentIndex), resolvedPrimarySegments.length - 1)
        const before = captureHistorySnapshot()
        const res = trimPrimarySegment(
          resolvedPrimarySegments,
          idx,
          edge,
          Math.round(mapped.sourceTime * 10) / 10,
          clip.primarySource?.durationSec ?? undefined,
        )
        applyPrimarySegments(res, false)
        if (shortcutCommitTimerRef.current) clearTimeout(shortcutCommitTimerRef.current)
        shortcutCommitTimerRef.current = setTimeout(() => {
          applyPrimarySegments(res, true, { historyBefore: before })
        }, SHORTCUT_COMMIT_DEBOUNCE_MS)
      } else if (event.key === "ArrowLeft") {
        event.preventDefault()
        stepPlayhead(event.shiftKey ? -SHIFT_STEP_SEC : -FRAME_SEC)
      } else if (event.key === "ArrowRight") {
        event.preventDefault()
        stepPlayhead(event.shiftKey ? SHIFT_STEP_SEC : FRAME_SEC)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [
    applyPrimarySegments,
    applySecondarySegments,
    canDeleteSelected,
    captureHistorySnapshot,
    clip.primarySource?.durationSec,
    confirmOverwrite,
    handleDeleteSelected,
    handleRedo,
    handleSplitAtPlayhead,
    handleUndo,
    history.future.length,
    history.past.length,
    maxSecondaryDurationByClipId,
    rendering,
    resolvedPrimarySegments,
    resolvedSecondarySegments,
    selectedSegmentIndex,
    selectedTrack,
    showSplitPreview,
    stepPlayhead,
    syncOffsetSec,
    togglePlay,
    totalOutDuration,
  ])

  const valid = trimValid
  const sourceWatermarkValid =
    !s.sourceWatermark ||
    s.sourceWatermark.format !== "custom" ||
    Boolean(s.sourceWatermark.text?.trim())
  const saveCropReady = cropSourceReadyForSave({
    layout,
    sourceUrl: sourceFields.sourceUrl,
    sourcePrep: sourceFields.sourcePrep,
    sourceSegmentMap: activeSegmentMap,
    trimStart: s.start,
    trimEnd: s.end,
    segments: resolvedPrimarySegments,
  })
  const canSave = valid && sourceWatermarkValid && saveCropReady && ambiguousCutIndices.length === 0
  const dirty = settingsDiffer(initialSettings, s)
  const failedRender = resolveFailedEditorRender({
    activeRenderId: render?.id ?? null,
    statusData: status.data,
    lastRender: data.lastRender,
    lastAttemptMode,
    lastSubmittedCopySettings: copyDraftSettings,
  })
  const canRetryFailedRender = failedRender?.copySettings
    ? validTrim(failedRender.copySettings.start, failedRender.copySettings.end) && !rendering
    : canSave && !rendering
  useEffect(() => {
    if (hydratedSignature === lastHydratedSignatureRef.current) return
    if (formTouched) return
    lastHydratedSignatureRef.current = hydratedSignature
    form.reset({ settings: hydratedSettings })
    const nextLayers = normalizeWatermarkSettingsList(hydratedSettings.watermark).map((layer) =>
      toWatermarkLayer(layer),
    )
    watermarkLayersRef.current = nextLayers
    setWatermarkLayers(nextLayers)
    setSelectedLayerId(nextLayers[0]?.layerId ?? null)
    commitSourceRange(
      hydratedSettings.start,
      hydratedSettings.end,
      hydratedSettings.primarySegments,
    )
  }, [commitSourceRange, form, formTouched, hydratedSettings, hydratedSignature])
  const hookCharCount = (s.hookText ?? "").length
  const outputAspectRatio: AspectRatio =
    layout || showSplitPreview ? "9:16" : (s.aspectRatio ?? "9:16")

  const layerTools = useLayerTools(
    watermarkLayers,
    watermarkLayers.find(layer => layer.layerId === selectedLayerId) ?? watermarkLayers[0],
    commitWatermarkLayers,
    handleDeleteWatermarkAsset,
    outputAspectRatio,
    missingText,
  )

  const timelineSettings = useMemo<Settings>(() => {
    if (!s.outro || s.outro.durationSec != null) return s
    const match = outros.data?.find((a) => a.id === s.outro?.outroId)
    return match
      ? { ...s, outro: { ...s.outro, durationSec: match.durationSec } }
      : s
  }, [s, outros.data])

  const effectiveMonitorView: MonitorView = layout ? monitorView : "source"
  const showSourceMonitor =
    effectiveMonitorView === "source" || effectiveMonitorView === "split"
  const showOutputMonitor =
    !!layout &&
    (effectiveMonitorView === "output" || effectiveMonitorView === "split")

  const applyPreset = (id: CropPresetId) => {
    const preset = CROP_PRESETS[id]
    patch({
      facecam: true,
      facecamLayout: {
        ...preset,
        ratio: layout?.ratio ?? preset.ratio,
        swap: layout?.swap ?? preset.swap,
      },
    })
  }

  const presetItems: { id: CropPresetId; label: string }[] = [
    { id: "topLeft", label: t.clipEditorPresetTopLeft },
    { id: "topRight", label: t.clipEditorPresetTopRight },
    { id: "bottomLeft", label: t.clipEditorPresetBottomLeft },
    { id: "bottomRight", label: t.clipEditorPresetBottomRight },
    { id: "full", label: t.clipEditorPresetFull },
  ]

  const inspectorTabs: {
    id: InspectorTab
    label: string
    icon: typeof Crop
    active: boolean
  }[] = [
    {
      id: "framing",
      label: t.clipEditorTabFraming,
      icon: Crop,
      active: Boolean(layout || (isTwoPanelSplit && firstVideoClip)),
    },
    {
      id: "text",
      label: t.clipEditorTabText,
      icon: Sparkles,
      active: Boolean(s.hookBanner || s.captions),
    },
    {
      id: "brand",
      label: t.clipEditorTabBrand,
      icon: Stamp,
      active: Boolean(
        watermarkLayers.length > 0 || s.sourceWatermark || s.outro,
      ),
    },
  ]

  const resetAll = () => {
    lastHydratedSignatureRef.current = JSON.stringify(initialSettings)
    form.reset({ settings: initialSettings })
    const restored = normalizeWatermarkSettingsList(
      initialSettings.watermark,
    ).map((layer) => toWatermarkLayer(layer))
    watermarkLayersRef.current = restored
    setWatermarkLayers(restored)
    setSelectedLayerId(restored[0]?.layerId ?? null)
    setHistory(EMPTY_EDITOR_HISTORY)
    setSelectedTrack("primary")
    setSelectedSegmentIndex(0)
    setSelectedCueInstanceId(null)
    setSelectedMotionId(null)
    setSecondaryQueue([])
    setLastSecondaryRange(null)
    setSecondaryFailures({})
    setDraftSecondarySources({})
    setDraftBrollPrep({ status: "idle" })
    setCommittedSourceRequest(
      resolveEditorSourceRequestPlan(
        initialSettings.start,
        initialSettings.end,
        initialSettings.primarySegments,
      ),
    )
    seek(0)
  }

  const maxPrimarySourceSec = useMemo(() => {
    const metaDur = clip.primarySource?.durationSec
    if (typeof metaDur === "number" && Number.isFinite(metaDur) && metaDur > 0) {
      return metaDur
    }
    return undefined
  }, [clip.primarySource?.durationSec])

  const nleTimelineProps = useMemo<NleTimelineProps>(
    () => ({
      clipId: clip.id,
      mode: timelineMode,
      onChangeMode: (nextMode) => {
        if (nextMode === "motion") setCanvasEditing(false)
        setTimelineMode(nextMode)
      },
      expanded: timelineExpanded,
      onToggleExpanded: () => setTimelineExpanded((v) => !v),
      primarySegments: resolvedPrimarySegments,
      maxPrimarySourceSec,
      secondary:
        showSplitPreview && splitScreen
          ? {
              swap: splitScreen.swap,
              syncOffsetSec: activePartSyncOffset,
              loopSecondary: activePartLoop,
              segments: resolvedSecondarySegments,
              maxDurationByClipId: maxSecondaryDurationByClipId,
              onChangeSegments: (next) => applySecondarySegments(next, false),
              onCommitSegments: (next) => applySecondarySegments(next, true),
            }
          : null,
      selectedTrack: showSplitPreview ? selectedTrack : "primary",
      selectedSegmentIndex,
      onSelectSegment: (track, index) => {
        setSelectedTrack(showSplitPreview ? track : "primary")
        setSelectedSegmentIndex(index)
      },
      canSplit: canSplitAtPlayhead,
      canDelete: canDeleteSelected,
      canUndo: history.past.length > 0,
      canRedo: history.future.length > 0,
      hasCuts,
      onSplitAtPlayhead: handleSplitAtPlayhead,
      onDeleteSelected: handleDeleteSelected,
      onUndo: handleUndo,
      onRedo: handleRedo,
      onResetCuts: handleResetCuts,
      onBeginTrackEdit: beginTrackEdit,
      onCancelTrackEdit: cancelTrackEdit,
      onChangePrimarySegments: (res) => applyPrimarySegments(res, false),
      onCommitPrimarySegments: (res) => applyPrimarySegments(res, true),
      filmstrip: effectiveFilmstrip,
      captionSource,
      captionSourceStatus,
      captionCueEdits: s.captionCueEdits ?? null,
      projectedCaptions,
      uncoveredCaptionRanges,
      captionsPreparing: captionsPreparePending,
      onPrepareCaptions: () => prepareCaptionsMutation.mutate(),
      selectedCueInstanceId,
      onSelectCueInstance: (inst) => setSelectedCueInstanceId(inst?.instanceId ?? null),
      onApplyCaptionEdit: handleApplyCaptionEdit,
      onToggleCaptionHidden: handleToggleCaptionHidden,
      motionSegments: s.motionSegments ?? [],
      selectedMotionId,
      onSelectMotionId: setSelectedMotionId,
      onSaveMotion: handleSaveMotion,
      onRemoveMotion: handleRemoveMotion,
      compositionPreview,
      needsCompositionPreview,
      savedFallbackMode: isSavedFallbackMode,
    }),
    [
      applyPrimarySegments,
      applySecondarySegments,
      beginTrackEdit,
      canDeleteSelected,
      canSplitAtPlayhead,
      cancelTrackEdit,
      captionSource,
      captionSourceStatus,
      captionsPreparePending,
      clip.id,
      compositionPreview,
      effectiveFilmstrip,
      handleApplyCaptionEdit,
      handleDeleteSelected,
      handleRedo,
      handleRemoveMotion,
      handleResetCuts,
      handleSaveMotion,
      handleSplitAtPlayhead,
      handleToggleCaptionHidden,
      handleUndo,
      hasCuts,
      history.future.length,
      history.past.length,
      isSavedFallbackMode,
      maxPrimarySourceSec,
      maxSecondaryDurationByClipId,
      needsCompositionPreview,
      prepareCaptionsMutation,
      projectedCaptions,
      resolvedPrimarySegments,
      resolvedSecondarySegments,
      s.captionCueEdits,
      s.motionSegments,
      selectedCueInstanceId,
      selectedMotionId,
      selectedSegmentIndex,
      selectedTrack,
      showSplitPreview,
      splitScreen,
      syncOffsetSec,
      timelineExpanded,
      timelineMode,
      uncoveredCaptionRanges,
    ],
  )

  const editorCaptionStyle = s.captionStyle ?? DEFAULT_CAPTION_STYLE
  const hookCaptionStyle = isTwoPanelSplit && splitScreen && !layout && editorCaptionStyle.positionY == null
    ? { ...editorCaptionStyle, positionY: resolveTwoPanelPcts(splitScreen).topPct / 100 }
    : editorCaptionStyle
  const autoFacecam = outputAspectRatio === "9:16" && s.facecam && !s.twoSpeakers && !splitScreen?.enabled
  const facecamSeam = layout ? (layout.swap ? 1 - layout.ratio : layout.ratio) : autoFacecam ? 840 / 1920 : undefined
  const { center: hookPositionCenter, overlapsCaptions } = liveHookCenter(
    hookOverlayPosition,
    s.captions ? hookCaptionStyle : undefined,
    Boolean(outputAspectRatio === "9:16" && s.twoSpeakers && !splitScreen?.enabled && !layout),
    Boolean(s.microPrompt?.enabled && hookOverlayDuration === "full_clip"),
    facecamSeam,
  )
  const overlayProps = {
    embedded: true,
    aspectRatio: outputAspectRatio,
    layers: overlayLayers,
    onEditText: layerTools.edit,
    selectedLayerId,
    onSelectLayer: (layerId: string) => {
      setSelectedLayerId(layerId)
    },
    onChangeLayer: (layerId: string, next: WatermarkSettings) => {
      handleUpdateWatermarkLayer(layerId, () => next)
    },
    captions: s.captions,
    captionStyle: editorCaptionStyle,
    activeCaption,
    hasTimedCaptions: Boolean(captionSource),
    motionSample: activeMotionSample,
    twoSpeakers: Boolean(s.twoSpeakers),
    onCaptionStyleChange: (captionStyle: NonNullable<Settings["captionStyle"]>) =>
      patch({ captionStyle }),
    showSafeZone: showSafeZone && outputAspectRatio === "9:16",
    hookMotion: hookMotion.style,
    showHookPreview: showHookPreview && Boolean(s.hookBanner),
    hookDisplayMode,
    hookOverlayDuration,
    hookPositionCenter,
    hookVisible: hookMotion.overlayVisible,
    microPromptText: microPromptPreviewText,
    hookTemplate: parseHookTemplate(s.hookTemplate),
    hookPreviewText: s.hookText?.trim() || clip.title || t.hookPreviewSample,
    sourceWatermark: s.sourceWatermark ?? null,
    sourceWatermarkText: sourceWatermarkPreview.text,
    sourceWatermarkPlatform: sourceWatermarkPreview.platform,
    sourceWatermarkPlaceholder: sourceWatermarkPreview.isPlaceholder,
    onSourceWatermarkChange: (next: NonNullable<Settings["sourceWatermark"]>) =>
      patch({ sourceWatermark: next }),
  }

  const [sourceVideoSize, setSourceVideoSize] = useState<{ src?: string; ratio: number }>()
  const sourceRatio = sourceVideoSize?.src === sourceVideoSrc ? sourceVideoSize?.ratio : undefined
  const [outputWidth, outputHeight] = outputAspectRatio.split(":").map(Number)
  const legacyCrop = useMemo(() => normalizeLegacyFreeCrop(s.freeCrop) ?? DEFAULT_FREE_CROP, [s.freeCrop])
  const crop = !isCompositionMode && !layeredCrop && s.reframe === "free_crop" && sourceFields.sourceUrl && sourceRatio
    ? freeCropWindow(legacyCrop, sourceRatio, outputWidth / outputHeight)
    : null
  const freeCropTarget = resolveFreeCropTargetSize(outputAspectRatio, splitScreen)
  // Standalone layered crop previews from the raw source; ready composition (Motion) keeps priority.
  const showLayeredStandard = Boolean(layeredCrop && !isThreePanelSplit && !showSplitPreview && !isCompositionMode && !isSavedFallbackMode)
  const toggleFreeCanvas = () => {
    const entering = !layeredCrop
    if (entering && timelineMode === "motion") setTimelineMode("normal")
    setCanvasEditing(entering)
    if (!entering) {
      patch(splitScreen?.enabled ? { freeCrop: null, reframe: "center_crop" } : { freeCrop: DEFAULT_FREE_CROP })
    }
  }
  useEffect(() => {
    if (!canvasEditing || layeredCrop || !rawSourceReady || !sourceRatio || isCompositionMode) return
    const layer1 = seedInitialFreeCropLayer({
      legacyCrop: !splitScreen?.enabled && s.reframe === "free_crop" ? legacyCrop : null,
      primaryFit: splitScreen?.enabled ? splitScreen.primaryFit : undefined,
      sourceRatio,
      targetWidth: freeCropTarget.width,
      targetHeight: freeCropTarget.height,
    })
    const layer2 = createAddedFreeCropLayer([layer1], sourceRatio, freeCropTarget.width, freeCropTarget.height)
    patch({ reframe: "free_crop", freeCrop: { layers: layer2 ? [layer1, layer2] : [layer1] } })
  }, [canvasEditing, layeredCrop, rawSourceReady, sourceRatio, isCompositionMode, splitScreen, s.reframe, legacyCrop, freeCropTarget.width, freeCropTarget.height, patch])
  const rememberSourceRatio = (node: HTMLVideoElement) => {
    if (node.videoHeight) setSourceVideoSize({ src: sourceVideoSrc, ratio: node.videoWidth / node.videoHeight })
  }
  const onRawMediaError = () => {
    if (rawSourceReady && !isSavedFallbackMode && !isCompositionMode) setBrokenRawSource(sourceFields.sourceUrl ?? null)
  }
  const onSplitPrimaryLoaded = (nextDuration: number) => {
    if (video.current) rememberSourceRatio(video.current)
    setDuration(nextDuration)
    seek(cursorRef.current)
  }
  const renderSplitMonitor = (primaryPanel?: ReactNode) => {
    if (!splitScreen) return primaryPanel
    if (isThreePanelSplit) {
      return (
        <EditorThreePanelPreview
          primaryVideoRef={video}
          splitScreen={splitScreen}
          panelImages={data.panelImages}
          splitParts={activeSplitParts}
          primarySegments={resolvedPrimarySegments}
          trimStartSec={s.start}
          trimEndSec={s.end}
          currentOutputTimeSec={cursor}
          primarySrc={sourceVideoSrc}
          primaryOffsetSec={offset}
          primarySegmentMap={activeSegmentMap}
          layeredFreeCrop={layeredCrop}
          sourceDisplayWidth={sourceFields.sourceDisplayWidth}
          sourceDisplayHeight={sourceFields.sourceDisplayHeight}
          primaryPanel={primaryPanel}
          onTogglePlay={togglePlay}
          onPrimaryLoadedMetadata={onSplitPrimaryLoaded}
          onPrimaryError={onRawMediaError}
          onPrimaryPlay={() => setPlaying(true)}
          onPrimaryPause={() => setPlaying(false)}
          onPrimaryEnded={() => setPlaying(false)}
          onPrimaryTimeUpdate={(timeSec) => setCursor(timeSec)}
          className="absolute inset-0"
        />
      )
    }
    if (showSplitPreview && activeSecondaryClip) {
      return (
        <EditorSplitPreview
          primaryVideoRef={video}
          secondaryVideoRef={secondaryVideo}
          splitScreen={splitScreen}
          secondaryClip={activeSecondaryClip}
          allClips={splitScreen.clips}
          primarySegments={resolvedPrimarySegments}
          secondarySegments={resolvedSecondarySegments}
          splitParts={activeSplitParts}
          layeredFreeCrop={layeredCrop}
          sourceDisplayWidth={sourceFields.sourceDisplayWidth}
          sourceDisplayHeight={sourceFields.sourceDisplayHeight}
          primaryPanel={primaryPanel}
          primarySrc={sourceVideoSrc}
          primaryBlocked={blockRenderedFallback}
          primaryPrep={sourcePrep}
          primaryRetryPending={sourcePrepMutation.isPending}
          primaryRetryError={sourcePrepMutation.error?.message}
          onRetryPrimary={() => sourcePrepMutation.mutate()}
          secondarySource={secondarySource}
          secondarySources={mergedSecondarySources}
          secondarySegmentStartSec={secondarySegmentStartSec}
          secondaryRetryPending={secondaryPrepMutation.isPending}
          secondaryRetryError={secondaryPrepMutation.error?.message}
          onRetrySecondary={(retryClipId) =>
            secondaryPrepMutation.mutate(
              retryClipId ?? activeSecondaryClip.id,
            )
          }
          trimStartSec={s.start}
          trimEndSec={s.end}
          primaryOffsetSec={offset}
          primarySegmentMap={activeSegmentMap}
          muted={muted}
          onTogglePlay={togglePlay}
          onPrimaryLoadedMetadata={onSplitPrimaryLoaded}
          onPrimaryError={onRawMediaError}
          onPrimaryPlay={() => setPlaying(true)}
          onPrimaryPause={() => setPlaying(false)}
          onPrimaryEnded={() => setPlaying(false)}
          onPrimaryTimeUpdate={(timeSec) => setCursor(timeSec)}
        />
      )
    }
    if (!primaryPanel || !isTwoPanelSplit) return primaryPanel
    const metrics = splitScreenPanelMetrics(splitScreen)
    return (
      <div className="absolute inset-x-0 overflow-hidden" style={{ top: `${metrics.primaryY / 19.2}%`, height: `${metrics.primaryHeight / 19.2}%` }}>
        {primaryPanel}
      </div>
    )
  }
  const videoFitClass =
    !sourceVideoSrc ||
    isCompositionMode ||
    s.reframe === "black_bars" ||
    outputAspectRatio === "16:9"
      ? "object-contain"
      : "object-cover"

  const sourcePreviewBlocked = isSourcePreviewBlocked({
    layout,
    sourceUrl: sourceFields.sourceUrl,
    sourcePrep,
    sourceSegmentMap: activeSegmentMap,
    trimStart: s.start,
    trimEnd: s.end,
    segments: resolvedPrimarySegments,
  })

  return (
    <div className="flex min-w-0 flex-col gap-3 pb-20 lg:h-[calc(100dvh-86px)] lg:min-h-[600px] lg:pb-0">
      {layerTools.dialog}
      {/* Studio Top Toolbar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            asChild
            className="h-9 shrink-0 gap-1.5 px-2.5 text-muted-foreground hover:text-foreground sm:h-8"
          >
            <Link to="/clips">
              <ArrowLeft className="size-4" aria-hidden="true" />
              <span>{t.clipEditorBack}</span>
            </Link>
          </Button>
          <Separator orientation="vertical" className="hidden h-5 sm:block" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h1
                title={clip.title}
                className="truncate font-display text-sm font-semibold tracking-tight text-foreground sm:text-base"
              >
                {clip.title}
              </h1>
              <Badge
                variant="secondary"
                className="hidden shrink-0 rounded-md font-mono text-[10px] font-medium sm:inline-flex"
              >
                {data.sourceUrl || needsOriginalSource
                  ? t.clipEditorSourcePreview
                  : t.clipEditorSavedPreview}
              </Badge>
              {dirty && !rendering && (
                <Badge
                  variant="outline"
                  className="shrink-0 gap-1 rounded-md border-border px-1.5 font-mono text-[10px] font-normal text-muted-foreground"
                >
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-[#087f68] dark:bg-[#5CE1C4]"
                  />
                  {t.clipEditorUnsaved}
                </Badge>
              )}
            </div>
          </div>
        </div>

        {/* Desktop Actions */}
        <div className="flex shrink-0 items-center gap-1.5">
          {dirty && !rendering && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={resetAll}
              className="h-9 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground sm:h-8"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">{t.clipEditorReset}</span>
            </Button>
          )}
          <div className="hidden items-center gap-1.5 lg:flex">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canSave || rendering}
              onClick={() => mutation.mutate({ mode: "new" })}
              className="h-8 gap-1.5 text-xs"
            >
              <CopyPlus className="size-3.5" aria-hidden="true" />
              {t.clipEditorSaveNew}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!canSave || rendering}
              onClick={() => setConfirmOverwrite(true)}
              className="h-8 gap-1.5 text-xs"
            >
              {rendering ? (
                <LoaderCircle
                  className="size-3.5 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <Save className="size-3.5" aria-hidden="true" />
              )}
              {t.clipEditorOverwrite}
            </Button>
          </div>
        </div>
      </header>

      {/* Active Render & Error Alerts */}
      {rendering && (
        <div
          role="status"
          aria-live="polite"
          className="flex shrink-0 flex-col gap-2 rounded-xl border border-[#087f68]/35 bg-[#087f68]/10 px-3.5 py-2.5 text-xs text-foreground dark:border-[#5CE1C4]/30 dark:bg-[#5CE1C4]/10"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <LoaderCircle
              className="size-4 shrink-0 animate-spin text-[#087f68] motion-reduce:animate-none dark:text-[#5CE1C4]"
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 font-medium">
              {t.clipEditorRenderingNotice}
              {renderProgress && (
                <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">
                  {renderProgress.message ?? stageText} · {Math.max(0, Math.min(100, Math.round(renderProgress.percent)))}% · {formatElapsed(renderProgress.elapsedSec)}
                </span>
              )}
            </span>
            {render && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="ml-auto min-h-11 text-xs sm:min-h-7 sm:h-7"
                disabled={cancelMutation.isPending}
                onClick={() => cancelMutation.mutate()}
              >
                {t.clipEditorCancelRender}
              </Button>
            )}
          </div>
          {renderProgress && (
            <div
              role="progressbar"
              aria-label={t.clipEditorRenderingNotice}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.max(0, Math.min(100, Math.round(renderProgress.percent)))}
              className="h-1.5 w-full overflow-hidden rounded-full bg-background/60"
            >
              <div
                className="h-full bg-[#087f68] transition-[width] duration-300 motion-reduce:transition-none dark:bg-[#5CE1C4]"
                style={{ width: `${Math.max(0, Math.min(100, Math.round(renderProgress.percent)))}%` }}
              />
            </div>
          )}
        </div>
      )}

      {!valid && (
        <Alert variant="destructive" className="shrink-0 py-2.5">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription>{t.clipEditorTrimInvalid}</AlertDescription>
        </Alert>
      )}

      {s.captions && (s.captionCueEdits?.length ?? 0) > 0 && uncoveredCaptionRanges.length > 0 && (
        <Alert className="shrink-0 py-2.5">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{st.nleCaptionIncompleteSave}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={captionsPreparePending || rendering}
              onClick={() => prepareCaptionsMutation.mutate()}
              className="min-h-11 sm:min-h-7 sm:h-7 text-xs"
            >
              {st.nleCaptionsLoad}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {mutation.error && !render && (
        <Alert variant="destructive" className="shrink-0 py-2.5">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription>{mutation.error.message}</AlertDescription>
        </Alert>
      )}

      {failedRender && (
        <Alert variant="destructive" className="shrink-0 py-2.5">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2.5">
            <span className="min-w-0 flex-1 break-words">
              {failedRender.fromLastRender
                ? `${t.clipEditorLastFailure} ${failedRender.error ?? t.clipEditorRenderFailed}`
                : (failedRender.error ?? t.clipEditorRenderFailed)}
            </span>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {dirty && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 text-xs sm:min-h-7 sm:h-7"
                  disabled={rendering}
                  onClick={resetAll}
                >
                  {t.clipEditorReset}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-xs sm:min-h-7 sm:h-7"
                disabled={!canRetryFailedRender}
                onClick={() =>
                  mutation.mutate({
                    mode: failedRender.mode,
                    ...(failedRender.copySettings
                      ? { settingsOverride: failedRender.copySettings }
                      : {}),
                  })
                }
              >
                {t.retry}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {statusLost && (
        <Alert variant="destructive" className="shrink-0 py-2.5">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span>{t.clipEditorStatusLost}</span>
            <Link to="/clips" className="font-medium underline underline-offset-4">
              {t.clipEditorBack}
            </Link>
          </AlertDescription>
        </Alert>
      )}

      {render && status.error && !statusLost && (
        <Alert className="shrink-0 py-2.5">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription>{t.clipEditorStatusRetry}</AlertDescription>
        </Alert>
      )}

      {/* Main NLE Studio Grid */}
      <div
        className={cn(
          "grid min-h-0 flex-1 grid-cols-1 gap-3",
          !timelineExpanded &&
            "lg:grid-cols-[minmax(0,1fr)_356px] xl:grid-cols-[minmax(0,1fr)_384px]",
        )}
      >
        {/* Left/Center Column: Monitor + Multi-Track Timeline */}
        <div className="flex min-h-0 min-w-0 flex-col gap-3">
          {/* Monitor Panel */}
          <section
            aria-label={t.sourceMonitor}
            className={cn(
              "flex flex-col overflow-hidden rounded-xl border border-border bg-card",
              timelineExpanded
                ? "h-[210px] shrink-0 sm:h-[230px] lg:h-[240px]"
                : "min-h-[260px] flex-1 lg:min-h-0",
            )}
          >
            {/* Monitor Bar */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5">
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
                {hasPlayableSource &&
                  (sourcePrep?.status === "failed" || sourcePrepMutation.isError) && (
                    <span
                      role="alert"
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-xs text-foreground"
                    >
                      <CircleAlert
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-destructive"
                      />
                      <span>
                        {sourcePrepMutation.error?.message ||
                          resolveEditorSourcePrepError(
                            sourcePrep,
                            sourceErrorMessages,
                            st.syncPrimaryUnavailable,
                          )}
                      </span>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label={t.retry}
                            className="size-11 sm:size-6"
                            disabled={sourcePrepMutation.isPending}
                            onClick={() => sourcePrepMutation.mutate()}
                          >
                            <RotateCcw aria-hidden="true" className="size-3" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">{t.retry}</TooltipContent>
                      </Tooltip>
                    </span>
                  )}
                {failedSecondaryExpansion && (
                  <span
                    role="alert"
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-xs text-foreground"
                  >
                    <CircleAlert
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-destructive"
                    />
                    <span>
                      {secondaryPrepMutation.error?.message ||
                        resolveEditorSourcePrepError(
                          failedSecondaryExpansion,
                          sourceErrorMessages,
                          st.syncPreviewUnavailable,
                        )}
                    </span>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={t.retry}
                          className="size-11 sm:size-6"
                          disabled={secondaryPrepMutation.isPending}
                          onClick={() =>
                            secondaryPrepMutation.mutate(failedSecondaryExpansion.range.clipId)
                          }
                        >
                          <RotateCcw aria-hidden="true" className="size-3" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">{t.retry}</TooltipContent>
                    </Tooltip>
                  </span>
                )}
                {layout && (
                  <div
                    role="group"
                    aria-label={t.frameViewLabel}
                    className="inline-flex items-center rounded-md border border-border bg-background p-0.5 text-[11px]"
                  >
                    {(
                      [
                        { id: "split", label: t.clipEditorMonitorSplit },
                        { id: "source", label: t.clipEditorMonitorSource },
                        { id: "output", label: t.clipEditorMonitorOutput },
                      ] as const
                    ).map((mode) => (
                      <button
                        key={mode.id}
                        type="button"
                        onClick={() => setMonitorView(mode.id)}
                        className={cn(
                          "rounded px-2 py-0.5 font-medium transition-colors",
                          effectiveMonitorView === mode.id
                            ? "bg-secondary text-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {mode.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {s.hookBanner && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant={showHookPreview ? "secondary" : "outline"}
                        size="sm"
                        aria-pressed={showHookPreview}
                        onClick={() => setShowHookPreview((v) => !v)}
                        className={cn(
                          "h-7 gap-1 px-2 text-[11px]",
                          showHookPreview &&
                            "border-amber-400/50 bg-amber-500/12 text-amber-700 hover:bg-amber-500/18 dark:text-amber-300",
                        )}
                      >
                        <PanelTop className="size-3" aria-hidden="true" />
                        <span className="hidden sm:inline">
                          {t.hookPreviewButton}
                        </span>
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                      {t.hookPreviewTooltip}
                    </TooltipContent>
                  </Tooltip>
                )}

                {outputAspectRatio === "9:16" && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant={showSafeZone ? "secondary" : "outline"}
                        size="sm"
                        aria-pressed={showSafeZone}
                        onClick={() => setShowSafeZone((v) => !v)}
                        className={cn(
                          "h-7 gap-1 px-2 text-[11px]",
                          showSafeZone &&
                            "border-rose-400/50 bg-rose-500/12 text-rose-600 hover:bg-rose-500/18 dark:text-rose-300",
                        )}
                      >
                        <Scan className="size-3" aria-hidden="true" />
                        <span className="hidden sm:inline">{t.safeZone}</span>
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                      {t.safeZoneTooltip}
                    </TooltipContent>
                  </Tooltip>
                )}

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => {
                    const nextMuted = !muted
                    if (video.current) video.current.muted = nextMuted
                    setMuted(nextMuted)
                  }}
                  aria-label={muted ? t.unmuteClip : t.muteClip}
                  className="size-7 text-muted-foreground hover:text-foreground"
                >
                  {muted ? (
                    <VolumeX className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Volume2 className="size-3.5" aria-hidden="true" />
                  )}
                </Button>
              </div>
            </div>

            {/* Matte Studio Monitor Well */}
            <div
              className={cn(
                "relative flex items-stretch justify-center gap-3 overflow-hidden bg-zinc-950 p-3",
                timelineExpanded
                  ? "min-h-0 flex-1"
                  : canvasEditActive
                    ? "h-[520px] sm:h-[460px] lg:h-auto lg:min-h-0 lg:flex-1"
                    : "h-[360px] sm:h-[420px] lg:h-auto lg:min-h-0 lg:flex-1",
              )}
            >
              {layout ? (
                <>
                  {/* Source Video + Interactive Crop Overlay */}
                  <div
                    className={cn(
                      "relative flex h-full items-center justify-center",
                      showSourceMonitor ? "min-w-0 flex-1" : "sr-only",
                    )}
                  >
                    {!sourceVideoSrc && sourcePreviewBlocked ? (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-3 rounded-md border border-dashed border-white/20 bg-black/80 px-4 text-center text-sm text-white/80">
                        {sourcePrep?.status === "preparing" ? (
                          <>
                            <LoaderCircle
                              className="size-8 animate-spin text-white/70"
                              aria-hidden="true"
                            />
                            <p>{t.clipEditorSourcePreparing}</p>
                          </>
                        ) : (
                          <>
                            <CircleAlert
                              className="size-8 text-amber-300"
                              aria-hidden="true"
                            />
                            <p>
                              {sourcePrep?.status === "unavailable"
                                ? t.clipEditorSourceUnavailable
                                : sourcePrepMutation.error?.message ||
                                  resolveEditorSourcePrepError(
                                    sourcePrep,
                                    sourceErrorMessages,
                                    t.clipEditorSourceFailed,
                                  )}
                            </p>
                            {sourcePrep?.status === "failed" && (
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                disabled={sourcePrepMutation.isPending}
                                onClick={() => sourcePrepMutation.mutate()}
                              >
                                {t.clipEditorSourceRetry}
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    ) : (
                    <video
                      ref={video}
                      src={sourceVideoSrc}
                      playsInline
                      preload="metadata"
                      onClick={togglePlay}
                      className="h-full max-h-full w-full cursor-pointer rounded-md bg-black object-contain"
                      onLoadedMetadata={(e) => {
                        setDuration(e.currentTarget.duration)
                        seek(cursorRef.current)
                      }}
                      onPlay={() => setPlaying(true)}
                      onPause={() => setPlaying(false)}
                      onEnded={() => setPlaying(false)}
                      onTimeUpdate={(e) => {
                        if (isCompositionMode || isSavedFallbackMode) {
                          setCursor(Math.max(0, Math.min(totalOutDuration, e.currentTarget.currentTime)))
                          return
                        }
                        setCursor(
                          sourceToOutputFrame(
                            resolvedPrimarySegments,
                            mapProxySecToSourceSec(
                              activeSegmentMap,
                              offset,
                              e.currentTarget.currentTime,
                            ),
                          ).outTime,
                        )
                      }}
                    />
                    )}
                    {showSourceMonitor && sourceVideoSrc && (
                      <EditorSourceCropOverlay
                        video={video}
                        mediaSrc={sourceVideoSrc}
                        layout={layout}
                        disabled={rendering || sourcePreviewBlocked}
                        activePanel={activeCropPanel}
                        onSelectPanel={(panel) => {
                          setActiveCropPanel(panel)
                          setTab("framing")
                        }}
                        onChange={(next) => patch({ facecamLayout: next })}
                      />
                    )}
                  </div>

                  {/* Live 9:16 Output Preview + Draggable Watermarks / Source / Subtitle */}
                  {showOutputMonitor && (
                    <div
                      className={cn(
                        "flex h-full shrink-0 items-center justify-center",
                        effectiveMonitorView === "split"
                          ? "w-[156px] sm:w-[196px] lg:w-[220px] xl:w-[248px]"
                          : "min-w-0 flex-1",
                        rendering && "pointer-events-none",
                      )}
                    >
                      <WatermarkOverlay
                        {...overlayProps}
                        background={
                          <EditorCropPreview
                            video={video}
                            mediaSrc={sourceVideoSrc}
                            layout={layout}
                            onClick={togglePlay}
                            className="absolute inset-0 size-full rounded-none ring-0"
                          />
                        }
                      />
                    </div>
                  )}
                </>
              ) : canvasEditActive && layeredCrop ? (
                /* Free Canvas edit mode: one raw primary <video> drives source handles + composited canvas */
                <div className={cn("relative flex h-full min-w-0 flex-1", rendering && "pointer-events-none")}>
                  <LayeredFreeCropEditor
                    mediaRef={video}
                    mediaSrc={sourceVideoSrc}
                    sourceRatio={sourceRatio ?? 0}
                    crop={layeredCrop}
                    targetWidth={freeCropTarget.width}
                    targetHeight={freeCropTarget.height}
                    sourceWidth={sourceFields.sourceDisplayWidth}
                    sourceHeight={sourceFields.sourceDisplayHeight}
                    outputAspectRatio={outputAspectRatio}
                    overlay={<WatermarkOverlay {...overlayProps} overCrop motionSample={undefined} />}
                    renderOutput={renderSplitMonitor}
                    onChange={(next) => patch({ freeCrop: normalizeFreeCrop(next) })}
                    onExitLayered={toggleFreeCanvas}
                    disabled={rendering}
                    notice={!sourceRatio && <span role="status">{t.clipEditorSourcePreparing}</span>}
                    video={
                      <video
                        ref={video}
                        src={sourceVideoSrc}
                        muted={muted}
                        playsInline
                        preload="auto"
                        onClick={togglePlay}
                        aria-label={t.sourceMonitor}
                        className="size-full cursor-pointer object-contain"
                        onLoadedMetadata={(e) => onSplitPrimaryLoaded(e.currentTarget.duration)}
                        onError={onRawMediaError}
                        onPlay={() => setPlaying(true)}
                        onPause={() => setPlaying(false)}
                        onEnded={() => setPlaying(false)}
                        onTimeUpdate={(e) => {
                          setCursor(
                            sourceToOutputFrame(
                              resolvedPrimarySegments,
                              mapProxySecToSourceSec(activeSegmentMap, offset, e.currentTarget.currentTime),
                            ).outTime,
                          )
                        }}
                      />
                    }
                  />
                </div>
              ) : !isCompositionMode && !isSavedFallbackMode && (isThreePanelSplit || showSplitPreview) && !layout ? (
                <div className={cn("relative flex h-full min-w-0 flex-1", rendering && "pointer-events-none")}>
                  <WatermarkOverlay {...overlayProps} background={renderSplitMonitor()} />
                </div>
              ) : (
                /* Standard Output Monitor + Draggable Watermarks / Source / Subtitle */
                <div
                  className={cn(
                    "relative flex h-full min-w-0 flex-1 items-center justify-center",
                    rendering && "pointer-events-none",
                  )}
                >
                  <WatermarkOverlay
                    {...overlayProps}
                    background={<>
                      <video
                        ref={video}
                        src={sourceVideoSrc}
                        playsInline
                        preload="metadata"
                        onClick={togglePlay}
                        className={cn(
                          "absolute inset-0 size-full cursor-pointer bg-black",
                          crop ? "max-w-none object-fill" : videoFitClass,
                          showLayeredStandard && "pointer-events-none opacity-0",
                        )}
                        style={crop ? {
                          width: `${100 / crop.width}%`,
                          height: `${100 / crop.height}%`,
                          left: `${100 * (0.5 - crop.centerX / crop.width)}%`,
                          top: `${100 * (0.5 - crop.centerY / crop.height)}%`,
                        } : undefined}
                        onLoadedMetadata={(e) => {
                          if (e.currentTarget.videoHeight) {
                            setSourceVideoSize({ src: sourceVideoSrc, ratio: e.currentTarget.videoWidth / e.currentTarget.videoHeight })
                          }
                          setDuration(e.currentTarget.duration)
                          seek(cursorRef.current)
                        }}
                        onPlay={() => setPlaying(true)}
                        onPause={() => setPlaying(false)}
                        onEnded={() => setPlaying(false)}
                        onTimeUpdate={(e) => {
                          if (isCompositionMode || isSavedFallbackMode) {
                            setCursor(
                              Math.max(0, Math.min(totalOutDuration, e.currentTarget.currentTime)),
                            )
                            return
                          }
                          setCursor(
                            sourceToOutputFrame(
                              resolvedPrimarySegments,
                              mapProxySecToSourceSec(
                                activeSegmentMap,
                                offset,
                                e.currentTarget.currentTime,
                              ),
                            ).outTime,
                          )
                        }}
                      />
                      {showLayeredStandard && layeredCrop && renderSplitMonitor(
                        <LayeredFreeCropCanvas
                          video={video}
                          mediaSrc={sourceVideoSrc}
                          layers={layeredCrop.layers}
                          targetWidth={freeCropTarget.width}
                          targetHeight={freeCropTarget.height}
                          sourceWidth={sourceFields.sourceDisplayWidth}
                          sourceHeight={sourceFields.sourceDisplayHeight}
                          onClick={togglePlay}
                          ariaLabel={t.freeCanvasOutputView}
                          className="absolute inset-0"
                        />
                      )}
                      </>
                    }
                  />
                </div>
              )}
            </div>
          </section>

          {/* Bottom Multi-Track Timeline */}
          <EditorTimeline
            settings={timelineSettings}
            offset={offset}
            duration={duration}
            cursor={cursor}
            playing={playing}
            disabled={rendering}
            validTrim={valid}
            nle={nleTimelineProps}
            onTogglePlay={togglePlay}
            onSeek={seek}
            onStep={stepPlayhead}
            onChangeTrim={(changes) => patch(changes)}
            onTrimCommit={({ start, end }) => commitSourceRange(start, end, null)}
            onSelectTab={setTab}
          />
        </div>

        {/* Right Column: Tabbed Inspector */}
        {!timelineExpanded && (
        <aside
          aria-label={t.clipEditorTitle}
          className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card"
        >
          {/* Inspector Tab Switcher */}
          <div
            role="tablist"
            className="grid shrink-0 grid-cols-3 gap-1 border-b border-border bg-muted/30 p-1.5"
          >
            {inspectorTabs.map((item) => {
              const Icon = item.icon
              const selected = tab === item.id
              return (
                <button
                  key={item.id}
                  role="tab"
                  type="button"
                  aria-selected={selected}
                  onClick={() => setTab(item.id)}
                  className={cn(
                    "relative flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "bg-card text-foreground shadow-2xs ring-1 ring-border"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{item.label}</span>
                  {item.active && (
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full bg-[#087f68] dark:bg-[#5CE1C4]"
                    />
                  )}
                </button>
              )
            })}
          </div>

          {/* Scrollable Inspector Body */}
          <fieldset
            disabled={rendering}
            className="min-h-0 flex-1 overflow-y-auto p-4 disabled:opacity-60"
          >
            {tab === "framing" && (
              <div className="space-y-4">
                {!layout && !s.twoSpeakers && (outputAspectRatio === "9:16" || !splitScreen?.enabled) && (
                  <section
                    aria-label={splitScreen?.enabled ? t.freeCanvasPrimaryPanel : t.freeCanvas}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/60 p-3"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <h2 className="text-sm font-medium text-foreground">
                        {splitScreen?.enabled ? t.freeCanvasPrimaryPanel : t.freeCanvas}
                      </h2>
                      <p className="text-xs text-muted-foreground">
                        {layeredCrop
                          ? t.freeCanvasLayersSummary.replace("{count}", String(layeredCrop.layers.length))
                          : t.freeCanvasHint}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {layeredCrop && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              size="icon"
                              variant={canvasEditing ? "default" : "outline"}
                              data-testid="editor-free-canvas-edit"
                              aria-label={canvasEditing ? t.freeCanvasDoneEditing : t.freeCanvasEditMode}
                              aria-pressed={canvasEditing}
                              disabled={!rawSourceReady}
                              onClick={() => {
                                if (!canvasEditing && timelineMode === "motion") setTimelineMode("normal")
                                setCanvasEditing((v) => !v)
                              }}
                              className="size-11 sm:size-8"
                            >
                              <Crop aria-hidden="true" className="size-4" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent side="bottom">
                            {canvasEditing ? t.freeCanvasDoneEditing : t.freeCanvasEditMode}
                          </TooltipContent>
                        </Tooltip>
                      )}
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            size="icon"
                            variant={layeredCrop ? "default" : "outline"}
                            data-testid="editor-free-canvas-toggle"
                            aria-label={layeredCrop ? t.freeCanvasDisable : t.freeCanvasEnable}
                            aria-pressed={Boolean(layeredCrop)}
                            disabled={!rawSourceReady && !layeredCrop}
                            onClick={toggleFreeCanvas}
                            className="size-11 sm:size-8"
                          >
                            <Layers aria-hidden="true" className="size-4" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">
                          {layeredCrop ? t.freeCanvasDisable : t.freeCanvasEnable}
                        </TooltipContent>
                      </Tooltip>
                    </div>
                    {!rawSourceReady && (
                      <div className="flex w-full flex-wrap items-center gap-2 text-xs text-foreground">
                        <span role="status" className="min-w-0 flex-1">
                          {sourcePrep?.status === "preparing" ? t.clipEditorSourcePreparing : t.clipEditorSourceUnavailable}
                        </span>
                        {sourcePrep?.status !== "preparing" && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={sourcePrepMutation.isPending}
                            className="min-h-11 sm:min-h-8"
                            onClick={() => {
                              if (brokenRawSource) setBrokenRawSource(null)
                              else sourcePrepMutation.mutate()
                            }}
                          >
                            {t.clipEditorSourceRetry}
                          </Button>
                        )}
                      </div>
                    )}
                  </section>
                )}
                {isTwoPanelSplit && splitScreen && !layout && (
                  <section
                    aria-label={t.clipEditorSplitSyncTitle}
                    className="space-y-3.5 rounded-lg border border-border bg-background/60 p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <h2 className="text-sm font-medium text-foreground">
                          {t.clipEditorSplitSyncTitle}
                        </h2>
                        <p className="text-xs text-muted-foreground">
                          {t.clipEditorSplitSyncHint}
                        </p>
                      </div>
                      <Badge
                        variant="secondary"
                        className="shrink-0 font-mono text-[11px] tabular-nums"
                      >
                        {formatSplitProportions(splitScreen)}
                      </Badge>
                    </div>

                    {(() => {
                      const currentClipId =
                        activeSecondarySegment?.clipId ?? activeSecondaryClip?.id ?? splitScreen.clips[0]?.id
                      const currentClip =
                        splitScreen.clips.find((c) => c.id === currentClipId) ??
                        activeSecondaryClip ??
                        splitScreen.clips[0] ??
                        null
                      const canAddClip = splitScreen.clips.length < SPLIT_SCREEN_MAX_CLIPS
                      const addLabel = canAddClip
                        ? t.editorAddBroll
                        : t.editorBrollSourceMaxReached.replace("{max}", String(SPLIT_SCREEN_MAX_CLIPS))
                      return (
                        <div className="space-y-2">
                          <div className="flex items-end gap-1.5">
                            <div className="min-w-0 flex-1">
                              {splitScreen.clips.length > 1 && activeSecondarySegment ? (
                                <SplitSegmentClipControl
                                  clips={splitScreen.clips}
                                  segment={activeSecondarySegment}
                                  segmentIndex={activeSecondarySegmentIndex}
                                  disabled={rendering}
                                  onChangeClipId={handleChangeSecondarySegmentClip}
                                />
                              ) : currentClip ? (
                                <div className="min-w-0 space-y-1">
                                  <span className="text-xs font-medium text-foreground">
                                    {st.segmentClip}
                                  </span>
                                  <div className="flex h-11 items-center gap-2 rounded-md border border-border bg-secondary/30 px-2.5 text-xs sm:h-9">
                                    <span className="truncate font-medium text-foreground">
                                      {currentClip.label.trim() || st.broll}
                                    </span>
                                  </div>
                                </div>
                              ) : null}
                            </div>
                            {currentClip && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="icon-sm"
                                    disabled={rendering}
                                    data-testid="editor-replace-broll"
                                    aria-label={t.editorReplaceBroll}
                                    onClick={(event) => {
                                      brollTriggerRef.current = event.currentTarget
                                      setBrollDialog({
                                        mode: "replace",
                                        targetClipId: currentClip.id,
                                        initialClip: currentClip,
                                      })
                                    }}
                                    className="size-11 shrink-0 sm:size-9"
                                  >
                                    <RefreshCw aria-hidden="true" className="size-4" />
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent side="top">{t.editorReplaceBroll}</TooltipContent>
                              </Tooltip>
                            )}
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="inline-flex shrink-0">
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="icon-sm"
                                    disabled={rendering || !canAddClip}
                                    data-testid="editor-add-broll"
                                    aria-label={addLabel}
                                    onClick={(event) => {
                                      brollTriggerRef.current = event.currentTarget
                                      setBrollDialog({
                                        mode: "add",
                                        initialClip: {
                                          id: createSplitClipId(),
                                          kind: "upload",
                                          label: "",
                                        },
                                      })
                                    }}
                                    className="size-11 shrink-0 sm:size-9"
                                  >
                                    <Plus aria-hidden="true" className="size-4" />
                                  </Button>
                                </span>
                              </TooltipTrigger>
                              <TooltipContent side="top">{addLabel}</TooltipContent>
                            </Tooltip>
                          </div>
                          {draftBrollPrep.status === "preparing" && (
                            <p
                              role="status"
                              className="flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground"
                            >
                              <LoaderCircle
                                aria-hidden="true"
                                className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                              />
                              <span>{t.editorBrollDraftPreparing}</span>
                            </p>
                          )}
                          {draftBrollPrep.status === "error" && (
                            <Alert variant="destructive" className="py-2">
                              <AlertDescription className="flex items-center justify-between gap-2 text-xs">
                                <span>{draftBrollPrep.message || t.editorBrollDraftError}</span>
                                {draftBrollPrep.clip && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="h-7 shrink-0 px-2 text-[11px]"
                                    onClick={() => {
                                      if (draftBrollPrep.clip) {
                                        void prepareDraftBrollSource(draftBrollPrep.clip, {
                                          splitTimeline: s.splitTimeline,
                                          splitParts: s.splitParts,
                                          syncOffsetSec: activePartSyncOffset,
                                        })
                                      }
                                    }}
                                  >
                                    {t.clipEditorSourceRetry}
                                  </Button>
                                )}
                              </AlertDescription>
                            </Alert>
                          )}
                        </div>
                      )
                    })()}
                    <Separator />

                    {activeSplitParts && (
                      <div className="space-y-2 rounded-md border border-border/70 bg-secondary/20 p-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="font-medium text-foreground">
                            {t.editorSplitPartsLabel}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={rendering}
                            data-testid="editor-clear-split-parts"
                            onClick={() => {
                              const before = captureHistorySnapshot()
                              pushHistory(before, { ...before, splitParts: null })
                              patch({ splitParts: null })
                              setAmbiguousCutIndices([])
                            }}
                            className="h-7 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                          >
                            {t.editorSplitPartClear}
                          </Button>
                        </div>
                        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t.editorSplitPartsLabel}>
                          {activeSplitParts.map((part, pIdx) => {
                            const isCurrent = activePartLookup?.partIndex === pIdx
                            const label =
                              activeSplitParts.length === 1
                                ? t.editorSplitPartShared
                                : t.reviewPartLabel.replace("{n}", String(pIdx + 1))
                            return (
                              <Button
                                key={`part-tab-${pIdx}`}
                                type="button"
                                size="sm"
                                variant={isCurrent ? "default" : "outline"}
                                aria-pressed={isCurrent}
                                data-testid={`editor-split-part-${pIdx}`}
                                onClick={() => {
                                  const firstIdx = part.primaryCutIndices[0] ?? 0
                                  let outSec = 0
                                  for (let i = 0; i < firstIdx && i < resolvedPrimarySegments.length; i += 1) {
                                    outSec += primaryOutputDuration([resolvedPrimarySegments[i]])
                                  }
                                  seek(outSec)
                                }}
                                className="min-h-9 px-2.5 text-[11px] sm:h-7 sm:min-h-7"
                              >
                                {label}
                                {part.kind === "empty" ? ` · ${t.editorSplitPartEmpty}` : ""}
                              </Button>
                            )
                          })}
                        </div>
                        {activePartLookup?.part.kind === "empty" && (
                          <p className="text-[11px] text-muted-foreground">
                            {t.editorSplitPartEmpty}
                          </p>
                        )}
                        {ambiguousCutIndices.length > 0 && (
                          <Alert variant="destructive" className="py-2">
                            <AlertDescription className="space-y-2 text-xs">
                              <p>{t.editorSplitPartAmbiguous}</p>
                              <div className="flex flex-wrap gap-1.5">
                                {activeSplitParts.map((_, pIdx) => (
                                  <Button
                                    key={`assign-part-${pIdx}`}
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => {
                                      const nextParts: SplitPart[] = activeSplitParts.map((part, idx) =>
                                        idx === pIdx
                                          ? {
                                              ...part,
                                              primaryCutIndices: Array.from(
                                                new Set([...part.primaryCutIndices, ...ambiguousCutIndices]),
                                              ).sort((a, b) => a - b),
                                            }
                                          : part,
                                      )
                                      patch({ splitParts: nextParts })
                                      setAmbiguousCutIndices([])
                                    }}
                                    className="h-7 px-2 text-[11px]"
                                  >
                                    {t.editorSplitPartAssignTo.replace("{n}", String(pIdx + 1))}
                                  </Button>
                                ))}
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => {
                                    const firstBroll = activeSplitParts.find(
                                      (part): part is Extract<SplitPart, { kind: "broll" }> =>
                                        part.kind === "broll",
                                    )
                                    const allIndices = resolvedPrimarySegments.map((_, i) => i)
                                    const sharedPart: SplitPart = firstBroll
                                      ? {
                                          ...firstBroll,
                                          primaryCutIndices: allIndices,
                                        }
                                      : { primaryCutIndices: allIndices, kind: "empty" }
                                    patch({ splitParts: [sharedPart] })
                                    setAmbiguousCutIndices([])
                                  }}
                                  className="h-7 px-2 text-[11px]"
                                >
                                  {t.editorSplitPartSwitchShared}
                                </Button>
                              </div>
                            </AlertDescription>
                          </Alert>
                        )}
                      </div>
                    )}

                    {firstVideoClip && (!activeSplitParts || activePartLookup?.part.kind === "broll") && (
                      <>
                        <SplitSyncOffsetControl
                          value={
                            activePartLookup?.part.kind === "broll"
                              ? (activePartLookup.part.syncOffsetSec ?? 0)
                              : resolveSplitSyncOffset(splitScreen)
                          }
                          disabled={rendering}
                          loopSecondary={
                            activePartLookup?.part.kind === "broll"
                              ? Boolean(activePartLookup.part.loopSecondary)
                              : resolveSplitLoopSecondary(splitScreen)
                          }
                          loopDisabled={splitScreen.clips.every((clip) => clip.mediaType === "image")}
                          onLoopChange={(next) => {
                            if (activeSplitParts && activePartLookup?.part.kind === "broll") {
                              const nextParts: SplitPart[] = activeSplitParts.map((part, idx) =>
                                idx === activePartLookup.partIndex && part.kind === "broll"
                                  ? { ...part, loopSecondary: next ? true : undefined }
                                  : part,
                              )
                              patch({ splitParts: nextParts })
                              return
                            }
                            patch({
                              splitScreen: {
                                ...splitScreen,
                                loopSecondary: next ? true : undefined,
                              },
                              resolvedSplitTimeline: null,
                            })
                          }}
                          onChange={(nextOffset) => {
                            if (activeSplitParts && activePartLookup?.part.kind === "broll") {
                              const nextParts: SplitPart[] = activeSplitParts.map((part, idx) =>
                                idx === activePartLookup.partIndex && part.kind === "broll"
                                  ? {
                                      ...part,
                                      syncOffsetSec: nextOffset === 0 ? undefined : nextOffset,
                                    }
                                  : part,
                              )
                              patch({ splitParts: nextParts })
                              return
                            }
                            patch({
                              splitScreen: {
                                ...splitScreen,
                                syncOffsetSec:
                                  nextOffset === 0 ? undefined : nextOffset,
                              },
                              resolvedSplitTimeline: null,
                            })
                          }}
                        />

                        <Separator />

                        <div className="space-y-2.5">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-medium text-foreground">
                              {t.clipEditorSplitSyncAudio}
                            </span>
                            <span className="font-mono tabular-nums text-muted-foreground">
                              {Math.round((splitScreen.secondaryVolume ?? 0) * 100)}%
                            </span>
                          </div>
                          <Slider
                            aria-label={t.clipEditorSplitSyncAudio}
                            min={0}
                            max={100}
                            step={1}
                            disabled={rendering}
                            value={[Math.round((splitScreen.secondaryVolume ?? 0) * 100)]}
                            onValueChange={([pct]) =>
                              patch({
                                splitScreen: {
                                  ...splitScreen,
                                  secondaryVolume: Math.round(pct) / 100,
                                },
                              })
                            }
                          />
                          <div className="grid grid-cols-4 gap-1.5 sm:gap-1">
                            {[0, 15, 50, 100].map((pct) => {
                              const selected =
                                Math.round((splitScreen.secondaryVolume ?? 0) * 100) === pct
                              return (
                                <Button
                                  key={pct}
                                  type="button"
                                  size="sm"
                                  variant={selected ? "secondary" : "outline"}
                                  aria-pressed={selected}
                                  disabled={rendering}
                                  onClick={() =>
                                    patch({
                                      splitScreen: {
                                        ...splitScreen,
                                        secondaryVolume: pct / 100,
                                      },
                                    })
                                  }
                                  className="min-h-11 px-1.5 font-mono text-xs tabular-nums sm:min-h-8 sm:text-[11px]"
                                >
                                  {pct === 0 ? `${st.mute} 0%` : `${pct}%`}
                                </Button>
                              )
                            })}
                          </div>
                        </div>
                      </>
                    )}

                    <Button
                      type="button"
                      variant={splitScreen.swap ? "secondary" : "outline"}
                      size="sm"
                      aria-pressed={splitScreen.swap}
                      disabled={rendering}
                      onClick={() =>
                        patch({
                          splitScreen: {
                            ...splitScreen,
                            swap: !splitScreen.swap,
                          },
                        })
                      }
                      className="min-h-11 w-full justify-center gap-2 text-xs sm:min-h-8"
                    >
                      <ArrowUpDown className="size-3.5" aria-hidden="true" />
                      {t.clipEditorSplitSyncSwap}
                    </Button>
                  </section>
                )}

                <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-background/60 p-3">
                  <div className="min-w-0 space-y-0.5">
                    <label
                      htmlFor="editor-custom-framing"
                      className="block text-sm font-medium text-foreground"
                    >
                      {t.clipEditorCustomFraming}
                    </label>
                    <p className="text-xs text-muted-foreground">
                      {isTwoPanelSplit
                        ? t.clipEditorSplitSyncDisableNotice
                        : t.clipEditorCustomFramingHint}
                    </p>
                  </div>
                  <Switch
                    id="editor-custom-framing"
                    checked={Boolean(layout)}
                    onCheckedChange={(checked) =>
                      patch({
                        facecam: checked,
                        facecamLayout: checked ? defaultLayout : null,
                        ...(checked && splitScreen?.enabled
                          ? { splitScreen: { ...splitScreen, enabled: false } }
                          : {}),
                      })
                    }
                  />
                </div>

                {layout && (
                  <>
                    {/* Quick Presets */}
                    <div className="space-y-2">
                      <span className="block text-xs font-medium text-muted-foreground">
                        {t.clipEditorPresets}
                      </span>
                      <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-5 lg:grid-cols-3">
                        {presetItems.map((preset) => (
                          <Button
                            key={preset.id}
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => applyPreset(preset.id)}
                            className="h-8 px-2 text-[11px]"
                          >
                            {preset.label}
                          </Button>
                        ))}
                      </div>
                    </div>

                    <Separator />

                    {/* Split Ratio & Swap */}
                    <div className="space-y-3">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-foreground">
                          {t.clipEditorFacecamHeight}
                        </span>
                        <span className="font-mono tabular-nums text-muted-foreground">
                          {Math.round(layout.ratio * 100)}% /{" "}
                          {Math.round((1 - layout.ratio) * 100)}%
                        </span>
                      </div>
                      <Slider
                        min={10}
                        max={90}
                        step={1}
                        aria-label={t.clipEditorFacecamHeight}
                        value={[Math.round(layout.ratio * 100)]}
                        onValueChange={([pct]) =>
                          patch({
                            facecamLayout: {
                              ...layout,
                              ratio: Number((pct / 100).toFixed(2)),
                            },
                          })
                        }
                      />
                      <Button
                        type="button"
                        variant={layout.swap ? "secondary" : "outline"}
                        size="sm"
                        onClick={() =>
                          patch({
                            facecamLayout: { ...layout, swap: !layout.swap },
                          })
                        }
                        className="w-full justify-center gap-2 text-xs"
                      >
                        <ArrowUpDown className="size-3.5" aria-hidden="true" />
                        {t.clipEditorSwapPanels}
                      </Button>
                    </div>

                    <Separator />

                    {/* Fine-Tune Panel Regions */}
                    <div className="space-y-3">
                      {(["facecam", "content"] as const).map((panel) => {
                        const isCam = panel === "facecam"
                        const isSelected = activeCropPanel === panel
                        return (
                          <div
                            key={panel}
                            onClick={() => setActiveCropPanel(panel)}
                            className={cn(
                              "space-y-2.5 rounded-lg border p-3 transition-colors",
                              isSelected
                                ? "border-foreground/35 bg-background"
                                : "border-border bg-background/40",
                            )}
                          >
                            <div className="flex items-center justify-between">
                              <span className="flex items-center gap-2 text-xs font-medium text-foreground">
                                <span
                                  aria-hidden="true"
                                  className={cn(
                                    "size-2 rounded-full",
                                    isCam
                                      ? "bg-[#087f68] dark:bg-[#5CE1C4]"
                                      : "bg-foreground/75",
                                  )}
                                />
                                {isCam
                                  ? t.clipEditorFacecamCrop
                                  : t.clipEditorContentCrop}
                              </span>
                              <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                                {Math.round(layout[panel].w * 100)}×
                                {Math.round(layout[panel].h * 100)}%
                              </span>
                            </div>

                            <div className="grid grid-cols-2 gap-x-3 gap-y-2.5">
                              {(
                                [
                                  { key: "w", label: t.clipEditorCropWidth, min: 5 },
                                  { key: "h", label: t.clipEditorCropHeight, min: 5 },
                                  { key: "x", label: t.clipEditorCropLeft, min: 0 },
                                  { key: "y", label: t.clipEditorCropTop, min: 0 },
                                ] as const
                              ).map(({ key, label, min }) => {
                                const maxPct = Math.max(
                                  min,
                                  Math.round(cropMax(layout[panel], key) * 100),
                                )
                                const valPct = Math.round(
                                  layout[panel][key] * 100,
                                )
                                return (
                                  <div key={key} className="space-y-1.5">
                                    <div className="flex items-center justify-between text-[11px]">
                                      <span className="text-muted-foreground">
                                        {label}
                                      </span>
                                      <span className="font-mono tabular-nums text-foreground">
                                        {valPct}%
                                      </span>
                                    </div>
                                    <Slider
                                      min={min}
                                      max={maxPct}
                                      step={1}
                                      aria-label={`${isCam ? t.clipEditorFacecamCrop : t.clipEditorContentCrop} ${label}`}
                                      value={[Math.min(maxPct, Math.max(min, valPct))]}
                                      onValueChange={([nextPct]) =>
                                        patch({
                                          facecamLayout: {
                                            ...layout,
                                            [panel]: {
                                              ...layout[panel],
                                              [key]: Number(
                                                (nextPct / 100).toFixed(2),
                                              ),
                                            },
                                          },
                                        })
                                      }
                                    />
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </>
                )}
              </div>
            )}

            {tab === "text" && (
              <div className="space-y-5">
                {/* Hook Banner */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <label
                      htmlFor="editor-show-hook"
                      className="text-sm font-medium text-foreground"
                    >
                      {t.clipEditorShowHook}
                    </label>
                    <Switch
                      id="editor-show-hook"
                      checked={Boolean(s.hookBanner)}
                      onCheckedChange={(checked) => {
                        patch({ hookBanner: checked })
                        if (!checked) setShowHookPreview(false)
                      }}
                    />
                  </div>

                  {s.hookBanner && (
                    <div className="space-y-3 rounded-lg border border-border bg-background/60 p-3">
                      <HookTemplatePreview
                        template={parseHookTemplate(s.hookTemplate)}
                        text={s.hookText?.trim() || clip.title || t.hookPreviewSample}
                        displayMode={hookDisplayMode}
                        overlayDuration={hookOverlayDuration}
                        positionCenter={hookPositionCenter}
                        motion={showHookPreview ? hookMotion.style : undefined}
                        visible={showHookPreview ? hookMotion.overlayVisible : true}
                        hasMotion={!isNoHookMotion(hookMotion.pair)}
                        onReplay={() => {
                          video.current?.pause()
                          setShowHookPreview(true)
                          hookMotion.replay()
                        }}
                      />
                      <HookTemplatePicker
                        value={parseHookTemplate(s.hookTemplate)}
                        label={t.clipEditorHookTemplate}
                        onChange={(tpl) => {
                          patch({ hookTemplate: tpl })
                          setShowHookPreview(true)
                        }}
                      />
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <label
                            htmlFor="editor-hook-text"
                            className="font-medium text-foreground"
                          >
                            {t.clipEditorHookText}
                          </label>
                          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                            {hookCharCount}/80
                          </span>
                        </div>
                        <textarea
                          id="editor-hook-text"
                          rows={2}
                          maxLength={80}
                          placeholder={t.clipEditorHookPlaceholder}
                          value={s.hookText ?? ""}
                          onChange={(e) => patch({ hookText: e.target.value })}
                          className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <span className="block text-xs font-medium text-foreground">
                          {t.hookDisplayModeLabel}
                        </span>
                        <ToggleGroup
                          type="single"
                          value={hookDisplayMode}
                          onValueChange={(value) => {
                            if (!value) return
                            patch({ hookDisplayMode: value as HookDisplayMode })
                            setShowHookPreview(true)
                          }}
                          aria-label={t.hookDisplayModeLabel}
                          spacing={1}
                          className="grid w-full grid-cols-2 rounded-lg border border-border bg-secondary/40 p-0.5"
                        >
                          {HOOK_DISPLAY_MODES.map((modeOption) => (
                            <ToggleGroupItem
                              key={modeOption}
                              value={modeOption}
                              size="sm"
                              className="min-h-11 rounded-md px-2 text-xs font-medium data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs sm:min-h-8"
                            >
                              {t.hookDisplayModes[modeOption]}
                            </ToggleGroupItem>
                          ))}
                        </ToggleGroup>
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          {t.hookDisplayModeHints[hookDisplayMode]}
                        </p>
                      </div>

                      {hookDisplayMode === "live_overlay" && (
                        <div className="space-y-1.5">
                          <span className="block text-xs font-medium text-foreground">
                            {t.hookOverlayDurationLabel}
                          </span>
                          <ToggleGroup
                            type="single"
                            value={String(hookOverlayDuration)}
                            onValueChange={(value) => {
                              if (!value) return
                              const next: HookOverlayDuration =
                                value === "full_clip" ? "full_clip" : Number(value)
                              patch({ hookOverlayDuration: next })
                              setShowHookPreview(true)
                            }}
                            aria-label={t.hookOverlayDurationLabel}
                            spacing={1}
                            className="grid w-full grid-cols-4 rounded-lg border border-border bg-secondary/40 p-0.5"
                          >
                            {HOOK_OVERLAY_DURATION_PRESETS.map((sec) => (
                              <ToggleGroupItem
                                key={sec}
                                value={String(sec)}
                                size="sm"
                                className="min-h-11 rounded-md px-1.5 font-mono text-xs tabular-nums data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs sm:min-h-8"
                              >
                                {sec}s
                              </ToggleGroupItem>
                            ))}
                            <ToggleGroupItem
                              value="full_clip"
                              size="sm"
                              className="min-h-11 rounded-md px-1.5 text-xs data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs sm:min-h-8"
                            >
                              {t.hookOverlayDurationFull}
                            </ToggleGroupItem>
                          </ToggleGroup>
                        </div>
                      )}

                      {hookDisplayMode === "live_overlay" && (
                        <HookOverlayPositionControl
                          value={hookOverlayPosition}
                          center={hookPositionCenter}
                          overlapsCaptions={overlapsCaptions}
                          onChange={(position) => {
                            patch({ hookOverlayPosition: position })
                            setShowHookPreview(true)
                          }}
                        />
                      )}
                      <HookMotionControls
                        motion={hookMotion}
                        show={() => { video.current?.pause(); setShowHookPreview(true) }}
                        hint={
                          hookDisplayMode === "live_overlay"
                            ? hookOverlayDuration === "full_clip"
                              ? t.hookOverlayFullHint
                              : t.hookOverlayFadeHint.replace("{duration}", `${hookOverlayDuration}s`)
                            : undefined
                        }
                      />
                    </div>
                  )}
                </div>

                <Separator />

                {/* Captions */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <label
                      htmlFor="editor-show-captions"
                      className="text-sm font-medium text-foreground"
                    >
                      {t.clipEditorShowCaptions}
                    </label>
                    <Switch
                      id="editor-show-captions"
                      checked={s.captions}
                      onCheckedChange={(checked) => patch({ captions: checked })}
                    />
                  </div>
                  {s.captions && (
                    <CaptionStyleEditor
                      value={s.captionStyle ?? DEFAULT_CAPTION_STYLE}
                      twoSpeakers={Boolean(s.twoSpeakers)}
                      onChange={(captionStyle) => patch({ captionStyle })}
                    />
                  )}
                </div>
              </div>
            )}

            {tab === "brand" && (
              <EditorBrandPanel
                watermarks={Array.from(watermarkMap.values())}
                watermarksError={Boolean(marks.error)}
                watermarkLayers={watermarkLayers}
                selectedLayerId={selectedLayerId}
                onSelectLayer={setSelectedLayerId}
                onToggleWatermark={handleToggleWatermark}
                layerControls={layerTools.controls}
                onSelectWatermarkAsset={handleSelectWatermarkAsset}
                onDeleteWatermarkAsset={handleDeleteWatermarkAsset}
                onUpdateLayer={handleUpdateWatermarkLayer}
                onMoveLayer={handleMoveWatermarkLayer}
                onRemoveLayer={handleRemoveWatermarkLayer}
                sourceWatermark={s.sourceWatermark ?? null}
                sourceWatermarkPreview={sourceWatermarkPreview}
                sourceInfoFetching={sourceInfoQuery.isFetching}
                onChangeSourceWatermark={(sourceWatermark) =>
                  patch({ sourceWatermark })
                }
                outros={outros.data ?? []}
                outrosError={Boolean(outros.error)}
                outro={s.outro ?? null}
                onChangeOutro={(outro) => patch({ outro })}
              />
            )}
          </fieldset>
        </aside>
        )}
      </div>

      {/* Mobile Sticky Save Dock */}
      <div className="fixed inset-x-0 bottom-0 z-30 flex items-center gap-2 border-t border-border bg-background/95 px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] backdrop-blur-md lg:hidden">
        <Button
          type="button"
          variant="outline"
          disabled={!canSave || rendering}
          onClick={() => mutation.mutate({ mode: "new" })}
          className="min-h-11 flex-1 gap-1.5 text-xs"
        >
          <CopyPlus className="size-4" aria-hidden="true" />
          {t.clipEditorSaveNew}
        </Button>
        <Button
          type="button"
          disabled={!canSave || rendering}
          onClick={() => setConfirmOverwrite(true)}
          className="min-h-11 flex-1 gap-1.5 text-xs"
        >
          {rendering ? (
            <LoaderCircle
              className="size-4 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <Save className="size-4" aria-hidden="true" />
          )}
          {t.clipEditorOverwrite}
        </Button>
      </div>

      {brollDialog && (
        <ReviewClipDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setBrollDialog(null)
              requestAnimationFrame(() => brollTriggerRef.current?.focus())
            }
          }}
          title={
            brollDialog.mode === "replace" ? t.editorReplaceBroll : t.editorAddBroll
          }
          fallbackLabel={brollDialog.initialClip.label || st.broll}
          durationSec={activeSecondaryDuration}
          initialClip={brollDialog.initialClip}
          isEditing={brollDialog.mode === "replace"}
          onSave={handleSaveEditorBrollClip}
        />
      )}

      {/* Overwrite Confirmation Dialog */}
      <AlertDialog open={confirmOverwrite} onOpenChange={setConfirmOverwrite}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t.clipEditorOverwriteTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              {t.clipEditorOverwriteDesc}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t.cancelAction}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmOverwrite(false)
                mutation.mutate({ mode: "overwrite" })
              }}
            >
              {t.clipEditorOverwriteConfirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
