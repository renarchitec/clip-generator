import { resolveMicroPromptText } from "@clipper/shared"
import { DEFAULT_FREE_CROP, freeCropWindow, normalizeFreeCrop } from "@/lib/free-crop"
import { HookMotionControls, useHookMotion } from "@/components/hook-motion"
import { parseHookMotion } from "@/lib/hook-motion"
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
import { useRuntime } from "@/lib/use-runtime"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useForm, useStore } from "@tanstack/react-form"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowLeft,
  ArrowUpDown,
  CircleAlert,
  CopyPlus,
  Crop,
  LoaderCircle,
  PanelTop,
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
} from "@/components/editor-crop-preview"
import {
  EditorSplitPreview,
  triggerSplitSecondaryPlay,
} from "@/components/editor-split-preview"
import {
  EditorTimeline,
  type InspectorTab,
} from "@/components/editor-timeline"
import { useSplitText } from "@/components/media-source-picker"
import { SplitSyncOffsetControl } from "@/components/split-sync-offset-control"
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
import { api, fetchSourceInfo, type ApiError, type AspectRatio } from "@/lib/api"
import {
  CROP_PRESETS,
  cancelRenderPath,
  conflictRenderId,
  cropMax,
  defaultLayout,
  editorRangeKey,
  cropSourceReadyForSave,
  editorSourceQueryPath,
  firstSplitPreviewVideo,
  needsOriginalSourceClip,
  originalPreviewReady,
  sourcePreviewBlocked as isSourcePreviewBlocked,
  sourcePrepMatchesTrim,
  prepareEditorSaveSettings,
  renderPollInterval,
  renderStatusPath,
  settingsDiffer,
  validTrim,
  type CropPresetId,
  type EditorData,
  type RenderStatus,
  type Settings,
} from "@/lib/clip-editor"
import { hookTemplates, parseHookTemplate } from "@/lib/hook-template"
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
  formatSplitProportions,
  resolveSplitSyncOffset,
} from "@/lib/split-screen"
import {
  WATERMARK_MAX_PER_JOB,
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
    refetchInterval: (state) =>
      state.state.data?.sourcePrep?.status === "preparing" ||
      hasPreparingSecondary(state.state.data)
        ? 2000
        : false,
  })

  return (
    <WorkspaceShell user={user}>
      {query.data ? (
        <Editor key={clipId} data={query.data} />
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

function Editor({ data }: { data: EditorData }) {
  const { clip } = data
  const t = useT()
  const st = useSplitText()
  const { language } = useLanguage()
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

  const form = useForm({ defaultValues: { settings: initialSettings } })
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
  const splitTimeline = s.start === data.settings.start && s.end === data.settings.end
    ? data.splitTimeline
    : undefined
  const firstVideo = useMemo(
    () => firstSplitPreviewVideo(splitScreen?.clips ?? [], splitTimeline),
    [splitScreen?.clips, splitTimeline],
  )
  const firstVideoClip = firstVideo?.clip ?? null
  const secondarySegmentStartSec = firstVideo?.sourceStartSec ?? 0
  const activeSecondaryClip = firstVideoClip ?? splitScreen?.clips[0] ?? null
  const showSplitPreview = Boolean(
    isTwoPanelSplit && activeSecondaryClip && !layout,
  )
  const video = useRef<HTMLVideoElement>(null)
  const secondaryVideo = useRef<HTMLVideoElement>(null)
  const [cursor, setCursor] = useState(s.start)
  const cursorRef = useRef(cursor)
  cursorRef.current = cursor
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
    normalizeWatermarkSettingsList(data.settings.watermark).map((layer) =>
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
  const { isDesktop } = useRuntime()
  const canCancelRender = !isDesktop

  const watermarkList = useMemo(() => marks.data ?? [], [marks.data])
  const watermarkMap = useMemo(
    () => new Map(watermarkList.map((w) => [w.id, w])),
    [watermarkList],
  )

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

  const handleAddWatermarkLayer = useCallback(() => {
    const firstAsset = watermarkList[0]
    const current = watermarkLayersRef.current
    if (!firstAsset || current.length >= WATERMARK_MAX_PER_JOB) return
    const created = toWatermarkLayer(
      defaultWatermarkSettings(firstAsset.id, current.length),
    )
    commitWatermarkLayers([...current, created], created.layerId)
  }, [commitWatermarkLayers, watermarkList])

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
  const [render, setRender] = useState<{ id: string } | null>(
    activeRenderId ? { id: activeRenderId } : null,
  )
  useEffect(() => {
    if (activeRenderId)
      setRender((current) => current ?? { id: activeRenderId })
  }, [activeRenderId])

  const mutation = useMutation({
    mutationFn: (mode: "new" | "overwrite") =>
      api<{ renderId: string; status: "rendering" }>(endpoint(clip.id), {
        method: "POST",
        body: JSON.stringify({
          mode,
          settings: prepareEditorSaveSettings(s, preparedSourceWatermark),
        }),
      }),
    onMutate: () => setRender(null),
    onSuccess: ({ renderId }) => setRender({ id: renderId }),
    onError: (error) => {
      // Already rendering (e.g. from another tab): follow that render instead of failing.
      const id = conflictRenderId(error)
      if (id) setRender({ id })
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
    onSuccess: (result) =>
      client.setQueryData(["clip-editor", clip.id, "render", render?.id], result),
  })

  const renderState = status.data?.status
  const renderProgress = status.data?.progress
  const stageText = renderProgress
    ? ((t.stages as Record<string, string>)[renderProgress.stage] ?? renderProgress.stage)
    : ""
  const statusLost = (status.error as ApiError | null)?.status === 404
  const rendering =
    mutation.isPending ||
    (!!render && !statusLost && (!renderState || renderState === "rendering"))

  useEffect(() => {
    if (!render || (renderState !== "done" && !statusLost)) return
    // Invalidate every cached clip query (incl. posters) so an overwrite shows the new render.
    void client.invalidateQueries()
    if (statusLost) return
    toast.success(t.clipEditorSavedToast, { id: render.id })
    const clipId = status.data?.clipId
    if (clipId && clipId !== clip.id)
      void navigate({ to: "/clips/$clipId/edit", params: { clipId } })
    else void navigate({ to: "/clips" })
  }, [
    render,
    renderState,
    statusLost,
    status.data?.clipId,
    clip.id,
    client,
    navigate,
    t.clipEditorSavedToast,
  ])

  const needsOriginalSource = needsOriginalSourceClip(clip)
  const trimValid = validTrim(s.start, s.end)
  const trimRangeKey = useMemo(
    () => editorRangeKey(s.start, s.end),
    [s.start, s.end],
  )
  const sourceRangeQuery = useQuery({
    queryKey: ["clip-editor-source", clip.id, trimRangeKey],
    queryFn: () =>
      api<EditorData>(editorSourceQueryPath(clip.id, s.start, s.end)),
    enabled: needsOriginalSource && (Boolean(layout) || isTwoPanelSplit) && trimValid,
    refetchInterval: (state) =>
      state.state.data?.sourcePrep?.status === "preparing" ||
      hasPreparingSecondary(state.state.data)
        ? 2000
        : false,
  })
  const sourceFields =
    needsOriginalSource &&
    (Boolean(layout) || isTwoPanelSplit) &&
    sourceRangeQuery.data
      ? sourceRangeQuery.data
      : data
  const sourcePrep = sourceFields.sourcePrep
  const previewReady = originalPreviewReady({
    sourceUrl: sourceFields.sourceUrl,
    sourcePrep,
    trimStart: s.start,
    trimEnd: s.end,
  })
  const prepMatchesTrim = sourcePrepMatchesTrim(sourcePrep, s.start, s.end)
  const blockRenderedFallback = (Boolean(layout) || showSplitPreview) && !previewReady
  const sourceVideoSrc = previewReady
    ? apiUrl(sourceFields.sourceUrl!)
    : blockRenderedFallback
      ? undefined
      : apiUrl(sourceFields.sourceUrl || `/clips/${clip.id}/stream`)
  const secondarySource = activeSecondaryClip
    ? (sourceFields.secondarySources?.[activeSecondaryClip.id] ??
      data.secondarySources?.[activeSecondaryClip.id] ??
      null)
    : null
  const offset =
    sourceFields.sourceTimelineOffset ??
    (sourceFields.sourceUrl ? 0 : clip.startSec)
  const hookDisplayMode = resolveEditorHookDisplayMode(s.hookDisplayMode)
  const hookOverlayDuration = normalizeHookOverlayDuration(s.hookOverlayDuration)
  const [hookPlaybackMs, setHookPlaybackMs] = useState(0)
  useEffect(() => {
    if (!showHookPreview || !playing) return
    const media = video.current
    if (!media) return
    setHookPlaybackMs(Math.max(0, (offset + media.currentTime - s.start) * 1000))
    let frame = 0
    let last = 0
    const tick = (now: number) => {
      if (now - last >= 33) {
        last = now
        setHookPlaybackMs(Math.max(0, (offset + media.currentTime - s.start) * 1000))
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [offset, playing, s.start, showHookPreview])
  const hookMotion = useHookMotion(
    parseHookMotion(s.hookMotion),
    showHookPreview && Boolean(s.hookBanner),
    (next) => patch({ hookMotion: next }),
    playing ? hookPlaybackMs : Math.max(0, (cursor - s.start) * 1000),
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
          body: JSON.stringify({ start: s.start, end: s.end }),
        },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["clip-editor", clip.id] })
      void client.invalidateQueries({
        queryKey: ["clip-editor-source", clip.id],
      })
    },
  })

  const secondaryPrepMutation = useMutation({
    mutationFn: (secondaryClipId: string) =>
      api<{ status: string; rangeKey?: string; error?: string }>(
        `/clips/${encodeURIComponent(clip.id)}/editor/source/retry`,
        {
          method: "POST",
          body: JSON.stringify({ secondaryClipId }),
        },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["clip-editor", clip.id] })
      void client.invalidateQueries({
        queryKey: ["clip-editor-source", clip.id],
      })
    },
  })

  useEffect(() => {
    if (!needsOriginalSource || (!layout && !isTwoPanelSplit) || !trimValid) return
    if (prepMatchesTrim && sourceFields.sourceUrl) return
    const timer = setTimeout(() => {
      void client.invalidateQueries({
        queryKey: ["clip-editor-source", clip.id],
      })
    }, 400)
    return () => clearTimeout(timer)
  }, [
    trimRangeKey,
    needsOriginalSource,
    layout,
    isTwoPanelSplit,
    trimValid,
    prepMatchesTrim,
    sourceFields.sourceUrl,
    clip.id,
    client,
  ])
  const seek = useCallback(
    (absolute: number) => {
      const clamped = Math.max(offset, absolute)
      if (video.current) {
        video.current.currentTime = Math.max(0, clamped - offset)
      }
      setCursor(clamped)
    },
    [offset],
  )

  const togglePlay = useCallback(() => {
    const media = video.current
    if (!media || rendering) return
    if (media.paused || media.ended) {
      void media.play().catch(() => {})
      if (showSplitPreview && splitScreen && firstVideoClip) {
        triggerSplitSecondaryPlay({
          primary: media,
          secondary: secondaryVideo.current,
          trimStartSec: s.start,
          trimEndSec: s.end,
          primaryOffsetSec: offset,
          secondaryKind: firstVideoClip.kind,
          secondaryStartSec: firstVideoClip.startSec,
          secondarySegmentStartSec,
          secondaryEndSec: firstVideoClip.endSec,
          secondaryTimelineOffset: secondarySource?.timelineOffset,
          secondaryDurationSec: firstVideoClip.durationSec,
          syncOffsetSec: resolveSplitSyncOffset(splitScreen),
          secondaryVolume: splitScreen.secondaryVolume,
          muted,
        })
      }
    } else {
      media.pause()
      secondaryVideo.current?.pause()
    }
  }, [
    firstVideoClip,
    muted,
    offset,
    rendering,
    s.start,
    s.end,
    secondarySegmentStartSec,
    secondarySource?.timelineOffset,
    showSplitPreview,
    splitScreen,
  ])

  useEffect(() => {
    if (video.current) {
      video.current.muted = muted
    }
  }, [muted, sourceVideoSrc, showSplitPreview])

  const stepPlayhead = useCallback(
    (delta: number) => {
      const maxBound = offset + Math.max(duration, 0)
      const next = Math.max(
        offset,
        Math.min(maxBound > offset ? maxBound : Infinity, cursor + delta),
      )
      seek(Math.round(next * 10) / 10)
    },
    [cursor, duration, offset, seek],
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || rendering || confirmOverwrite) return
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
      } else if (event.key === "i" || event.key === "I") {
        event.preventDefault()
        patch({ start: Math.round(cursor * 10) / 10 })
      } else if (event.key === "o" || event.key === "O") {
        event.preventDefault()
        patch({ end: Math.round(cursor * 10) / 10 })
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
  }, [rendering, confirmOverwrite, togglePlay, patch, cursor, stepPlayhead])

  const valid = trimValid
  const sourceWatermarkValid =
    !s.sourceWatermark ||
    s.sourceWatermark.format !== "custom" ||
    Boolean(s.sourceWatermark.text?.trim())
  const saveCropReady = cropSourceReadyForSave({
    layout,
    sourceUrl: sourceFields.sourceUrl,
    sourcePrep,
    trimStart: s.start,
    trimEnd: s.end,
  })
  const canSave = valid && sourceWatermarkValid && saveCropReady
  const dirty = settingsDiffer(initialSettings, s)
  const hookCharCount = (s.hookText ?? "").length
  const outputAspectRatio: AspectRatio =
    layout || showSplitPreview ? "9:16" : (s.aspectRatio ?? "9:16")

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
    form.setFieldValue("settings", initialSettings)
    const restored = normalizeWatermarkSettingsList(
      initialSettings.watermark,
    ).map((layer) => toWatermarkLayer(layer))
    watermarkLayersRef.current = restored
    setWatermarkLayers(restored)
    setSelectedLayerId(restored[0]?.layerId ?? null)
    seek(initialSettings.start)
  }

  const overlayProps = {
    embedded: true,
    aspectRatio: outputAspectRatio,
    layers: overlayLayers,
    selectedLayerId,
    onSelectLayer: (layerId: string) => {
      setSelectedLayerId(layerId)
    },
    onChangeLayer: (layerId: string, next: WatermarkSettings) => {
      handleUpdateWatermarkLayer(layerId, () => next)
    },
    captions: s.captions,
    captionStyle: s.captionStyle ?? DEFAULT_CAPTION_STYLE,
    twoSpeakers: Boolean(s.twoSpeakers),
    onCaptionStyleChange: (captionStyle: NonNullable<Settings["captionStyle"]>) =>
      patch({ captionStyle }),
    showSafeZone: showSafeZone && outputAspectRatio === "9:16",
    hookMotion: hookMotion.style,
    showHookPreview: showHookPreview && Boolean(s.hookBanner),
    hookDisplayMode,
    hookOverlayDuration,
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
  const crop = s.reframe === "free_crop" && sourceFields.sourceUrl && sourceRatio
    ? freeCropWindow(normalizeFreeCrop(s.freeCrop) ?? DEFAULT_FREE_CROP, sourceRatio, outputWidth / outputHeight)
    : null
  const videoFitClass =
    !sourceVideoSrc ||
    s.reframe === "black_bars" ||
    outputAspectRatio === "16:9"
      ? "object-contain"
      : "object-cover"

  const sourcePreviewBlocked = isSourcePreviewBlocked({
    layout,
    sourceUrl: sourceFields.sourceUrl,
    sourcePrep,
    trimStart: s.start,
    trimEnd: s.end,
  })

  return (
    <div className="flex min-w-0 flex-col gap-3 pb-20 lg:h-[calc(100dvh-86px)] lg:min-h-[600px] lg:pb-0">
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
              onClick={() => mutation.mutate("new")}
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
          className="flex shrink-0 items-center gap-2.5 rounded-xl border border-[#087f68]/35 bg-[#087f68]/10 px-3.5 py-2.5 text-xs text-foreground dark:border-[#5CE1C4]/30 dark:bg-[#5CE1C4]/10"
        >
          <LoaderCircle
            className="size-4 shrink-0 animate-spin text-[#087f68] motion-reduce:animate-none dark:text-[#5CE1C4]"
            aria-hidden="true"
          />
          <span className="font-medium">
            {t.clipEditorRenderingNotice}
            {renderProgress && (
              <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">
                {renderProgress.message ?? stageText} · {renderProgress.percent}% · {formatElapsed(renderProgress.elapsedSec)}
              </span>
            )}
          </span>
          {render && canCancelRender && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="ml-auto h-7 text-xs"
              disabled={cancelMutation.isPending}
              onClick={() => cancelMutation.mutate()}
            >
              {t.clipEditorCancelRender}
            </Button>
          )}
        </div>
      )}

      {!valid && (
        <Alert variant="destructive" className="shrink-0 py-2.5">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription>{t.clipEditorTrimInvalid}</AlertDescription>
        </Alert>
      )}

      {mutation.error && !render && (
        <Alert variant="destructive" className="shrink-0 py-2.5">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription>{mutation.error.message}</AlertDescription>
        </Alert>
      )}

      {renderState === "failed" && (
        <Alert variant="destructive" className="shrink-0 py-2.5">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription>
            {status.data?.error ?? t.clipEditorRenderFailed}
          </AlertDescription>
        </Alert>
      )}

      {!render && data.lastRender && (
        <Alert variant="destructive" className="shrink-0 py-2.5">
          <CircleAlert className="size-4" aria-hidden="true" />
          <AlertDescription>
            {t.clipEditorLastFailure} {data.lastRender.error}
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
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_356px] xl:grid-cols-[minmax(0,1fr)_384px]">
        {/* Left/Center Column: Monitor + Multi-Track Timeline */}
        <div className="flex min-h-0 min-w-0 flex-col gap-3">
          {/* Monitor Panel */}
          <section
            aria-label={t.sourceMonitor}
            className="flex min-h-[260px] flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card lg:min-h-0"
          >
            {/* Monitor Bar */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  {t.sourceMonitor}
                </span>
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
            <div className="relative flex h-[360px] items-stretch justify-center gap-3 overflow-hidden bg-zinc-950 p-3 sm:h-[420px] lg:h-auto lg:min-h-0 lg:flex-1">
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
                                : sourcePrep?.error ?? t.clipEditorSourceFailed}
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
                      onTimeUpdate={(e) =>
                        setCursor(offset + e.currentTarget.currentTime)
                      }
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
              ) : showSplitPreview && splitScreen && activeSecondaryClip ? (
                /* Live Two-Panel Split Screen Sync Monitor */
                <div
                  className={cn(
                    "relative flex h-full min-w-0 flex-1 items-center justify-center",
                    rendering && "pointer-events-none",
                  )}
                >
                  <WatermarkOverlay
                    {...overlayProps}
                    background={
                      <EditorSplitPreview
                        primaryVideoRef={video}
                        secondaryVideoRef={secondaryVideo}
                        splitScreen={splitScreen}
                        secondaryClip={activeSecondaryClip}
                        primarySrc={sourceVideoSrc}
                        primaryBlocked={blockRenderedFallback}
                        primaryPrep={sourcePrep}
                        primaryRetryPending={sourcePrepMutation.isPending}
                        onRetryPrimary={() => sourcePrepMutation.mutate()}
                        secondarySource={secondarySource}
                        secondarySegmentStartSec={secondarySegmentStartSec}
                        secondaryRetryPending={secondaryPrepMutation.isPending}
                        onRetrySecondary={() =>
                          secondaryPrepMutation.mutate(activeSecondaryClip.id)
                        }
                        trimStartSec={s.start}
                        trimEndSec={s.end}
                        primaryOffsetSec={offset}
                        muted={muted}
                        onTogglePlay={togglePlay}
                        onPrimaryLoadedMetadata={(nextDur) => {
                          setDuration(nextDur)
                          seek(cursorRef.current)
                        }}
                        onPrimaryPlay={() => setPlaying(true)}
                        onPrimaryPause={() => setPlaying(false)}
                        onPrimaryEnded={() => setPlaying(false)}
                        onPrimaryTimeUpdate={(absSec) => setCursor(absSec)}
                      />
                    }
                  />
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
                    background={
                      <video
                        ref={video}
                        src={sourceVideoSrc}
                        playsInline
                        preload="metadata"
                        onClick={togglePlay}
                        className={cn(
                          "absolute inset-0 size-full cursor-pointer bg-black",
                          crop ? "max-w-none object-fill" : videoFitClass,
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
                        onTimeUpdate={(e) =>
                          setCursor(offset + e.currentTarget.currentTime)
                        }
                      />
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
            onTogglePlay={togglePlay}
            onSeek={seek}
            onStep={stepPlayhead}
            onChangeTrim={(changes) => patch(changes)}
            onSelectTab={setTab}
          />
        </div>

        {/* Right Column: Tabbed Inspector */}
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

                    {firstVideoClip && (
                      <>
                        <SplitSyncOffsetControl
                          value={resolveSplitSyncOffset(splitScreen)}
                          disabled={rendering}
                          onChange={(nextOffset) =>
                            patch({
                              splitScreen: {
                                ...splitScreen,
                                syncOffsetSec:
                                  nextOffset === 0 ? undefined : nextOffset,
                              },
                            })
                          }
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
                      <div className="space-y-1.5">
                        <span className="block text-xs font-medium text-foreground">
                          {t.clipEditorHookTemplate}
                        </span>
                        <div className="grid grid-cols-2 gap-1.5">
                          {hookTemplates.map((tpl) => {
                            const selected =
                              parseHookTemplate(s.hookTemplate) === tpl
                            return (
                              <button
                                key={tpl}
                                type="button"
                                onClick={() =>
                                  patch({
                                    hookTemplate: parseHookTemplate(tpl),
                                  })
                                }
                                className={cn(
                                  "min-h-8 rounded-md border px-2.5 py-1.5 text-left text-xs capitalize transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                  selected
                                    ? "border-foreground bg-secondary font-medium text-foreground"
                                    : "border-border bg-background text-muted-foreground hover:text-foreground",
                                )}
                              >
                                {tpl.replaceAll("_", " ")}
                              </button>
                            )
                          })}
                        </div>
                      </div>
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
                watermarks={watermarkList}
                watermarksError={Boolean(marks.error)}
                watermarkLayers={watermarkLayers}
                selectedLayerId={selectedLayerId}
                onSelectLayer={setSelectedLayerId}
                onToggleWatermark={handleToggleWatermark}
                onAddLayer={handleAddWatermarkLayer}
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
      </div>

      {/* Mobile Sticky Save Dock */}
      <div className="fixed inset-x-0 bottom-0 z-30 flex items-center gap-2 border-t border-border bg-background/95 px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] backdrop-blur-md lg:hidden">
        <Button
          type="button"
          variant="outline"
          disabled={!canSave || rendering}
          onClick={() => mutation.mutate("new")}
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
                mutation.mutate("overwrite")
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
