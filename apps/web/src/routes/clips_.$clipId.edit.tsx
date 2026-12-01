import { createFileRoute, Link, redirect } from "@tanstack/react-router"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useForm, useStore } from "@tanstack/react-form"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  ArrowLeft,
  ArrowUpDown,
  CircleAlert,
  CopyPlus,
  Crop,
  LoaderCircle,
  RotateCcw,
  Save,
  Sparkles,
  Stamp,
  Volume2,
  VolumeX,
} from "lucide-react"
import { toast } from "sonner"
import { WorkspaceShell } from "@/components/chrome"
import { CaptionStyleEditor } from "@/components/caption-style-editor"
import {
  EditorCropPreview,
  EditorSourceCropOverlay,
} from "@/components/editor-crop-preview"
import {
  EditorTimeline,
  type InspectorTab,
} from "@/components/editor-timeline"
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { DEFAULT_CAPTION_STYLE } from "@/lib/caption-style"
import { getCurrentUser } from "@/lib/auth"
import { api, type ApiError } from "@/lib/api"
import {
  CROP_PRESETS,
  conflictRenderId,
  cropMax,
  defaultLayout,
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
import { useT } from "@/lib/i18n"
import { DEFAULT_SOURCE_WATERMARK } from "@/lib/source-watermark"
import { cn } from "@/lib/utils"
import { normalizeJobWatermarks, type Watermark } from "@/lib/watermark"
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
const NONE_VALUE = "__none__"

function EditorPage() {
  const { clipId } = Route.useParams()
  const { user } = Route.useRouteContext()
  const t = useT()
  const query = useQuery({
    queryKey: ["clip-editor", clipId],
    queryFn: () => api<EditorData>(endpoint(clipId)),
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
  const form = useForm({ defaultValues: { settings: data.settings } })
  const s = useStore(form.store, (state) => state.values.settings)
  const patch = useCallback(
    (changes: Partial<Settings>) =>
      form.setFieldValue("settings", (old) => ({ ...old, ...changes })),
    [form],
  )

  const layout = s.facecamLayout
  const video = useRef<HTMLVideoElement>(null)
  const [cursor, setCursor] = useState(s.start)
  const [duration, setDuration] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [tab, setTab] = useState<InspectorTab>("framing")
  const [monitorView, setMonitorView] = useState<MonitorView>("split")
  const [activeCropPanel, setActiveCropPanel] = useState<"facecam" | "content">(
    "facecam",
  )
  const [confirmOverwrite, setConfirmOverwrite] = useState(false)

  const navigate = Route.useNavigate()
  const client = useQueryClient()

  const marks = useQuery({
    queryKey: ["editor-watermarks"],
    queryFn: () => api<Watermark[]>("/watermarks"),
  })
  const outros = useQuery({
    queryKey: ["editor-outros"],
    queryFn: () => api<Outro[]>("/outros"),
  })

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
        body: JSON.stringify({ mode, settings: s }),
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

  const renderState = status.data?.status
  const statusLost = (status.error as ApiError | null)?.status === 404
  const rendering =
    mutation.isPending ||
    (!!render && !statusLost && (!renderState || renderState === "rendering"))

  useEffect(() => {
    if (!render || (renderState !== "done" && !statusLost)) return
    // Invalidate every cached clip query (incl. posters) so an overwrite shows the new render.
    void client.invalidateQueries()
    if (statusLost) return
    toast.success(t.clipEditorSavedToast)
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

  const offset = data.sourceUrl ? 0 : clip.startSec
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
    } else {
      media.pause()
    }
  }, [rendering])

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
      if (rendering || confirmOverwrite) return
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

  const valid = validTrim(s.start, s.end)
  const dirty = settingsDiffer(data.settings, s)
  const selectedWatermarkId =
    normalizeJobWatermarks(s.watermark)[0]?.watermarkId ?? ""
  const hookCharCount = (s.hookText ?? "").length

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
      active: Boolean(layout),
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
      active: Boolean(selectedWatermarkId || s.sourceWatermark || s.outro),
    },
  ]

  const resetAll = () => {
    form.setFieldValue("settings", data.settings)
    seek(data.settings.start)
  }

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
                {data.sourceUrl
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
              disabled={!valid || rendering}
              onClick={() => mutation.mutate("new")}
              className="h-8 gap-1.5 text-xs"
            >
              <CopyPlus className="size-3.5" aria-hidden="true" />
              {t.clipEditorSaveNew}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!valid || rendering}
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
          <span className="font-medium">{t.clipEditorRenderingNotice}</span>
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
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
              <div className="flex items-center gap-2">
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

              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => {
                  const media = video.current
                  if (!media) return
                  media.muted = !media.muted
                  setMuted(media.muted)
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

            {/* Matte Studio Monitor Well */}
            <div className="relative flex min-h-[230px] flex-1 items-center justify-center gap-3 overflow-hidden bg-zinc-950 p-3 sm:min-h-[300px] lg:min-h-0">
              {/* Source Video + Interactive Crop Overlay */}
              <div
                className={cn(
                  "relative flex h-full max-h-[42svh] items-center justify-center lg:max-h-full",
                  showSourceMonitor ? "min-w-0 flex-1" : "sr-only",
                )}
              >
                <video
                  ref={video}
                  src={data.sourceUrl || `/api/clips/${clip.id}/stream`}
                  playsInline
                  preload="metadata"
                  onClick={togglePlay}
                  className="h-full max-h-full w-full cursor-pointer rounded-md bg-black object-contain"
                  onLoadedMetadata={(e) => {
                    setDuration(e.currentTarget.duration)
                    seek(s.start)
                  }}
                  onPlay={() => setPlaying(true)}
                  onPause={() => setPlaying(false)}
                  onEnded={() => setPlaying(false)}
                  onTimeUpdate={(e) =>
                    setCursor(offset + e.currentTarget.currentTime)
                  }
                />
                {layout && showSourceMonitor && (
                  <EditorSourceCropOverlay
                    video={video}
                    layout={layout}
                    disabled={rendering}
                    activePanel={activeCropPanel}
                    onSelectPanel={(panel) => {
                      setActiveCropPanel(panel)
                      setTab("framing")
                    }}
                    onChange={(next) => patch({ facecamLayout: next })}
                  />
                )}
              </div>

              {/* Live 9:16 Output Preview */}
              {showOutputMonitor && layout && (
                <div
                  className={cn(
                    "flex h-full shrink-0 items-center justify-center",
                    effectiveMonitorView === "split"
                      ? "max-h-[42svh] w-[140px] sm:w-[175px] lg:max-h-full lg:w-[205px]"
                      : "max-h-[42svh] w-[200px] sm:w-[230px] lg:max-h-full lg:w-[250px]",
                  )}
                >
                  <EditorCropPreview
                    video={video}
                    layout={layout}
                    className="max-h-full w-full"
                  />
                </div>
              )}
            </div>
          </section>

          {/* Bottom Multi-Track Timeline */}
          <EditorTimeline
            settings={s}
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
                <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-background/60 p-3">
                  <div className="min-w-0 space-y-0.5">
                    <label
                      htmlFor="editor-custom-framing"
                      className="block text-sm font-medium text-foreground"
                    >
                      {t.clipEditorCustomFraming}
                    </label>
                    <p className="text-xs text-muted-foreground">
                      {t.clipEditorCustomFramingHint}
                    </p>
                  </div>
                  <Switch
                    id="editor-custom-framing"
                    checked={Boolean(layout)}
                    onCheckedChange={(checked) =>
                      patch({
                        facecam: checked,
                        facecamLayout: checked ? defaultLayout : null,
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
                      onCheckedChange={(checked) =>
                        patch({ hookBanner: checked })
                      }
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
                      onChange={(captionStyle) => patch({ captionStyle })}
                    />
                  )}
                </div>
              </div>
            )}

            {tab === "brand" && (
              <div className="space-y-4">
                {(marks.error || outros.error) && (
                  <Alert variant="destructive" className="py-2">
                    <CircleAlert className="size-4" aria-hidden="true" />
                    <AlertDescription>{t.clipEditorAssetsError}</AlertDescription>
                  </Alert>
                )}

                {/* Watermark Select */}
                <div className="space-y-1.5">
                  <label
                    htmlFor="editor-watermark-select"
                    className="block text-xs font-medium text-foreground"
                  >
                    {t.clipEditorWatermarkLabel}
                  </label>
                  <Select
                    value={selectedWatermarkId || NONE_VALUE}
                    onValueChange={(value) =>
                      patch({
                        watermark:
                          value !== NONE_VALUE
                            ? {
                                watermarkId: value,
                                x: 0.05,
                                y: 0.05,
                                scale: 0.2,
                                opacity: 1,
                                filePath: null,
                              }
                            : null,
                      })
                    }
                  >
                    <SelectTrigger id="editor-watermark-select" className="w-full">
                      <SelectValue placeholder={t.clipEditorNone} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE_VALUE}>
                        {t.clipEditorNone}
                      </SelectItem>
                      {marks.data?.map((m) => (
                        <SelectItem key={m.id} value={m.id}>
                          {m.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Source Watermark */}
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background/60 p-3">
                  <label
                    htmlFor="editor-source-watermark"
                    className="text-sm font-medium text-foreground"
                  >
                    {t.clipEditorSourceWatermarkLabel}
                  </label>
                  <Switch
                    id="editor-source-watermark"
                    checked={Boolean(s.sourceWatermark)}
                    onCheckedChange={(checked) =>
                      patch({
                        sourceWatermark: checked
                          ? DEFAULT_SOURCE_WATERMARK
                          : null,
                      })
                    }
                  />
                </div>

                <Separator />

                {/* Outro Select */}
                <div className="space-y-1.5">
                  <label
                    htmlFor="editor-outro-select"
                    className="block text-xs font-medium text-foreground"
                  >
                    {t.clipEditorOutroLabel}
                  </label>
                  <Select
                    value={s.outro?.outroId || NONE_VALUE}
                    onValueChange={(value) => {
                      if (value === NONE_VALUE) {
                        patch({ outro: null })
                        return
                      }
                      const asset = outros.data?.find((a) => a.id === value)
                      patch({
                        outro: asset
                          ? {
                              outroId: asset.id,
                              durationSec: asset.durationSec,
                              filePath: null,
                            }
                          : null,
                      })
                    }}
                  >
                    <SelectTrigger id="editor-outro-select" className="w-full">
                      <SelectValue placeholder={t.clipEditorNone} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE_VALUE}>
                        {t.clipEditorNone}
                      </SelectItem>
                      {outros.data?.map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.name} ({a.durationSec.toFixed(1)}s)
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}
          </fieldset>
        </aside>
      </div>

      {/* Mobile Sticky Save Dock */}
      <div className="fixed inset-x-0 bottom-0 z-30 flex items-center gap-2 border-t border-border bg-background/95 px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] backdrop-blur-md lg:hidden">
        <Button
          type="button"
          variant="outline"
          disabled={!valid || rendering}
          onClick={() => mutation.mutate("new")}
          className="min-h-11 flex-1 gap-1.5 text-xs"
        >
          <CopyPlus className="size-4" aria-hidden="true" />
          {t.clipEditorSaveNew}
        </Button>
        <Button
          type="button"
          disabled={!valid || rendering}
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
