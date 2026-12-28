import { useQueryClient } from "@tanstack/react-query"
import {
  DEFAULT_HOOK_MOTION,
  DEFAULT_HOOK_TEMPLATE,
  HOOK_INTRO_DURATION_MS,
  HOOK_MOTION_PRESETS,
  HOOK_TEMPLATES,
  type HookDisplayMode,
  type HookMotionPair,
  type HookMotionPreset,
  type HookTemplate,
  type WorkspaceResponse,
} from "@clipper/shared"
import {
  ArrowDown,
  ArrowUp,
  CircleAlert,
  Film,
  Inbox,
  Info,
  Layers,
  LoaderCircle,
  X,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  ResponsiveDialog,
  ResponsiveDialogClose,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useSplitText } from "@/components/media-source-picker"
import { HookTemplateSwatch } from "@/components/hook-template-picker"
import { useClipPoster } from "@/hooks/use-clip-poster"
import {
  CLIP_MERGE_HOOK_TEXT_MAX,
  CLIP_MERGE_MAX,
  CLIP_MERGE_MIN,
  CLIP_MERGE_TITLE_MAX,
  DEFAULT_MERGE_INTRO_HOOK_MODE,
  getMergeClipsStatus,
  mergeClips,
  resolveClipWorkspaceId,
  workspacesKey,
  type ApiError,
  type AspectRatio,
  type MergeIntroHookMode,
  type SharedClip,
} from "@/lib/api"
import { useT } from "@/lib/i18n"
import { formatTimeInput } from "@/lib/time-input"
import { cn } from "@/lib/utils"
import { workspaceColorDotClass, workspaceIconComponent } from "@/lib/workspaces"

export type MergeClipItem = {
  id: string
  title: string
  startSec: number
  endSec: number
  workspaceId?: string | null
  editorRevision?: number
  hookBanner?: boolean
  hookText?: string | null
  hookDisplayMode?: HookDisplayMode
  job?: { id: string; url: string; workspaceId?: string | null; aspectRatio: AspectRatio }
}

const UNCATEGORIZED_VALUE = "__uncategorized__"
const POLL_INTERVAL_MS = 1000
const POLL_TIMEOUT_MS = 630_000
const HOOK_INTRO_SEC = HOOK_INTRO_DURATION_MS / 1000
const SHORT_TRIM_GUARD_SEC = 1.0

function hasIntroCardHook(clip: MergeClipItem): boolean {
  return Boolean(
    clip.hookBanner &&
      (clip.hookText?.trim() || clip.hookText == null) &&
      (clip.hookDisplayMode ?? "intro_card") === "intro_card",
  )
}

function hasLiveOverlayHook(clip: MergeClipItem): boolean {
  return Boolean(
    clip.hookBanner &&
      clip.hookText?.trim() &&
      clip.hookDisplayMode === "live_overlay",
  )
}

function defaultWorkspaceId(clips: MergeClipItem[], workspaces: WorkspaceResponse[]): string | null {
  if (clips.length === 0) return null
  const first = resolveClipWorkspaceId(clips[0])
  if (!first) return null
  if (!clips.every((clip) => resolveClipWorkspaceId(clip) === first)) return null
  return workspaces.some((ws) => ws.id === first) ? first : null
}

function MergeClipThumb({ clip }: { clip: MergeClipItem }) {
  const poster = useClipPoster(clip.id, clip.editorRevision)
  return (
    <span className="relative grid h-12 w-9 shrink-0 place-items-center overflow-hidden rounded-md border border-border bg-muted">
      {poster.url ? (
        <img
          src={poster.url}
          alt=""
          width={36}
          height={48}
          className="size-full object-cover"
        />
      ) : (
        <Film aria-hidden="true" className="size-4 text-muted-foreground" />
      )}
    </span>
  )
}

export function MergeClipsDialog({
  open,
  onOpenChange,
  initialClips,
  workspaces,
  onMerged,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialClips: MergeClipItem[]
  workspaces: WorkspaceResponse[]
  onMerged?: (clip: SharedClip) => void
}) {
  const t = useT()
  const m = t.mergeClips
  const sessionKey = useMemo(
    () => initialClips.slice(0, CLIP_MERGE_MAX).map((clip) => clip.id).join(","),
    [initialClips],
  )

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent
        className="flex max-h-[90dvh] max-w-xl flex-col gap-0 overflow-hidden p-0 sm:p-0"
        mobileClassName="pb-0"
        onInteractOutside={(event) => {
          if ((event.target as Element | null)?.closest?.("[data-sonner-toaster]")) {
            event.preventDefault()
          }
        }}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-6 sm:py-4">
          <div className="flex min-w-0 items-start gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-secondary text-foreground"
            >
              <Layers className="size-4" />
            </span>
            <div className="min-w-0">
              <ResponsiveDialogTitle className="font-display text-lg font-medium tracking-[-.02em]">
                {m.title}
              </ResponsiveDialogTitle>
              <ResponsiveDialogDescription className="mt-0.5">
                {m.description}
              </ResponsiveDialogDescription>
            </div>
          </div>
          <ResponsiveDialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-11 shrink-0 sm:size-9"
              aria-label={m.closeDialog}
            >
              <X aria-hidden="true" className="size-4" />
            </Button>
          </ResponsiveDialogClose>
        </div>

        {open && (
          <MergeClipsBody
            key={sessionKey}
            initialClips={initialClips}
            workspaces={workspaces}
            onMerged={onMerged}
            onClose={() => onOpenChange(false)}
          />
        )}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

function MergeClipsBody({
  initialClips,
  workspaces,
  onMerged,
  onClose,
}: {
  initialClips: MergeClipItem[]
  workspaces: WorkspaceResponse[]
  onMerged?: (clip: SharedClip) => void
  onClose: () => void
}) {
  const t = useT()
  const m = t.mergeClips
  const st = useSplitText()
  const client = useQueryClient()

  const [clips, setClips] = useState<MergeClipItem[]>(() =>
    initialClips.slice(0, CLIP_MERGE_MAX),
  )
  const [title, setTitle] = useState("")
  const [workspaceId, setWorkspaceId] = useState<string | null>(() =>
    defaultWorkspaceId(initialClips.slice(0, CLIP_MERGE_MAX), workspaces),
  )
  const [introHookMode, setIntroHookMode] = useState<MergeIntroHookMode>(
    DEFAULT_MERGE_INTRO_HOOK_MODE,
  )
  const [hookText, setHookText] = useState("")
  const [hookTemplate, setHookTemplate] = useState<HookTemplate>(DEFAULT_HOOK_TEMPLATE)
  const [hookMotion, setHookMotion] = useState<HookMotionPair>({ ...DEFAULT_HOOK_MOTION })
  const [isMerging, setIsMerging] = useState(false)
  const [errorMessage, setErrorMessage] = useState("")

  const pollTimerRef = useRef<number | null>(null)
  const deadlineTimerRef = useRef<number | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  const clearTimers = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
    if (deadlineTimerRef.current !== null) {
      window.clearTimeout(deadlineTimerRef.current)
      deadlineTimerRef.current = null
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimers()
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [])

  const truncatedTotal = initialClips.length > CLIP_MERGE_MAX ? initialClips.length : null
  const trimmedHookText = hookText.trim()
  const hasNewHook = trimmedHookText.length > 0
  const anyIntroCard = useMemo(() => clips.some(hasIntroCardHook), [clips])
  const anyLiveOverlay = useMemo(() => clips.some(hasLiveOverlayHook), [clips])
  const effectiveIntroMode: MergeIntroHookMode = hasNewHook ? "strip_all" : introHookMode

  const firstAspect: AspectRatio = clips[0]?.job?.aspectRatio ?? "9:16"
  const hasMixedAspect = useMemo(() => {
    const aspects = new Set(clips.map((clip) => clip.job?.aspectRatio ?? "9:16"))
    return aspects.size > 1
  }, [clips])

  const estimatedDurationSec = useMemo(() => {
    let total = 0
    for (let index = 0; index < clips.length; index++) {
      const clip = clips[index]
      const rawDur = Math.max(0, clip.endSec - clip.startSec)
      if (hasIntroCardHook(clip)) {
        const includesIntro = clip.job?.url === "Merged clips"
        const actualDur = includesIntro ? rawDur : rawDur + HOOK_INTRO_SEC
        const trimsIntro =
          (effectiveIntroMode === "strip_all" || index > 0) &&
          actualDur > SHORT_TRIM_GUARD_SEC
        total += trimsIntro
          ? includesIntro
            ? Math.max(0, rawDur - HOOK_INTRO_SEC)
            : rawDur
          : actualDur
      } else {
        total += rawDur
      }
    }
    if (hasNewHook) total += HOOK_INTRO_SEC
    return total
  }, [clips, effectiveIntroMode, hasNewHook])

  const moveClip = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= clips.length || isMerging) return
    setClips((prev) => {
      const next = [...prev]
      const [moved] = next.splice(index, 1)
      next.splice(target, 0, moved)
      return next
    })
  }

  const removeClip = (index: number) => {
    if (clips.length <= CLIP_MERGE_MIN || isMerging) return
    setClips((prev) => prev.filter((_, i) => i !== index))
  }

  const stopPolling = () => {
    clearTimers()
    abortRef.current?.abort()
    abortRef.current = null
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isMerging || clips.length < CLIP_MERGE_MIN || clips.length > CLIP_MERGE_MAX) return

    stopPolling()
    setErrorMessage("")
    setIsMerging(true)

    const controller = new AbortController()
    abortRef.current = controller
    let timedOut = false

    deadlineTimerRef.current = window.setTimeout(() => {
      timedOut = true
      clearTimers()
      controller.abort()
      if (!mountedRef.current) return
      setIsMerging(false)
      setErrorMessage(m.timeoutError)
    }, POLL_TIMEOUT_MS)

    try {
      const started = await mergeClips({
        clipIds: clips.map((clip) => clip.id),
        ...(title.trim() ? { title: title.trim() } : {}),
        workspaceId,
        introHookMode: effectiveIntroMode,
        ...(hasNewHook
          ? {
              hookText: trimmedHookText,
              hookTemplate,
              hookMotion,
            }
          : {}),
      })
      if (timedOut || !mountedRef.current || controller.signal.aborted) return

      const poll = async () => {
        if (timedOut || !mountedRef.current || controller.signal.aborted) return
        try {
          const status = await getMergeClipsStatus(started.mergeId, controller.signal)
          if (timedOut || !mountedRef.current || controller.signal.aborted) return

          if (status.status === "done") {
            clearTimers()
            setIsMerging(false)
            void client.invalidateQueries({ queryKey: ["clips"] })
            void client.invalidateQueries({ queryKey: ["jobs"] })
            void client.invalidateQueries({ queryKey: workspacesKey })
            toast.success(m.successToast)
            if (status.clip) onMerged?.(status.clip)
            onClose()
            return
          }

          if (status.status === "failed") {
            clearTimers()
            setIsMerging(false)
            setErrorMessage(status.error || m.errorFallback)
            return
          }

          pollTimerRef.current = window.setTimeout(() => {
            void poll()
          }, POLL_INTERVAL_MS)
        } catch (err) {
          if (timedOut || !mountedRef.current || controller.signal.aborted) return
          clearTimers()
          const apiErr = err as Partial<ApiError>
          setIsMerging(false)
          setErrorMessage(apiErr.serverMessage || m.errorFallback)
        }
      }

      pollTimerRef.current = window.setTimeout(() => {
        void poll()
      }, POLL_INTERVAL_MS)
    } catch (err) {
      if (timedOut || !mountedRef.current || controller.signal.aborted) return
      clearTimers()
      const apiErr = err as Partial<ApiError>
      setIsMerging(false)
      setErrorMessage(apiErr.serverMessage || m.errorFallback)
    }
  }

  const canSubmit = !isMerging && clips.length >= CLIP_MERGE_MIN && clips.length <= CLIP_MERGE_MAX

  return (
    <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6">
        {errorMessage && (
          <Alert variant="destructive">
            <CircleAlert aria-hidden="true" className="size-4" />
            <AlertDescription>{errorMessage}</AlertDescription>
          </Alert>
        )}

        <section className="space-y-2.5" aria-labelledby="merge-clips-order-heading">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3
              id="merge-clips-order-heading"
              className="text-sm font-medium text-foreground"
            >
              {m.orderHeading}
            </h3>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="font-mono tabular-nums">
                {m.summaryCount.replace("{count}", String(clips.length))}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-foreground">
                {m.estimatedDuration.replace("{duration}", formatTimeInput(estimatedDurationSec))}
              </span>
            </div>
          </div>

          {clips.length < CLIP_MERGE_MIN ? (
            <div className="rounded-lg border border-dashed border-border bg-secondary/25 px-4 py-6 text-center text-sm text-muted-foreground">
              {m.emptyClipsState}
            </div>
          ) : (
            <ol role="list" className="space-y-2">
              {clips.map((clip, index) => {
                const dur = Math.max(0, clip.endSec - clip.startSec)
                const clipAspect = clip.job?.aspectRatio ?? "9:16"
                const introHook = hasIntroCardHook(clip)
                const liveHook = hasLiveOverlayHook(clip)
                const clipName = clip.title || `${t.clip} ${index + 1}`

                return (
                  <li
                    key={clip.id}
                    className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/20 p-2.5 sm:flex-row sm:items-center sm:gap-3"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <span className="w-5 shrink-0 text-center font-mono text-xs font-medium tabular-nums text-muted-foreground">
                        {index + 1}
                      </span>
                      <MergeClipThumb clip={clip} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-foreground" title={clipName}>
                          {clipName}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-xs tabular-nums text-muted-foreground">
                            {formatTimeInput(dur)}
                          </span>
                          <Badge
                            variant="outline"
                            className="h-5 rounded-md px-1.5 font-mono text-[10px] tabular-nums"
                          >
                            {clipAspect}
                          </Badge>
                          {introHook && (
                            <Badge variant="secondary" className="h-5 rounded-md px-1.5 text-[10px]">
                              {m.introHookBadge}
                            </Badge>
                          )}
                          {liveHook && (
                            <Badge variant="secondary" className="h-5 rounded-md px-1.5 text-[10px]">
                              {m.liveHookBadge}
                            </Badge>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center justify-end gap-1.5 border-t border-border/60 pt-2 sm:border-t-0 sm:pt-0">
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        disabled={index === 0 || isMerging}
                        onClick={() => moveClip(index, -1)}
                        aria-label={m.moveUp.replace("{title}", clipName)}
                        className="size-11 sm:size-8"
                      >
                        <ArrowUp aria-hidden="true" className="size-4 sm:size-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        disabled={index === clips.length - 1 || isMerging}
                        onClick={() => moveClip(index, 1)}
                        aria-label={m.moveDown.replace("{title}", clipName)}
                        className="size-11 sm:size-8"
                      >
                        <ArrowDown aria-hidden="true" className="size-4 sm:size-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        disabled={clips.length <= CLIP_MERGE_MIN || isMerging}
                        onClick={() => removeClip(index)}
                        aria-label={m.removeClip.replace("{title}", clipName)}
                        className="size-11 text-muted-foreground hover:text-destructive sm:size-8"
                      >
                        <X aria-hidden="true" className="size-4 sm:size-3.5" />
                      </Button>
                    </div>
                  </li>
                )
              })}
            </ol>
          )}

          {truncatedTotal !== null && (
            <Alert>
              <Info aria-hidden="true" className="size-4" />
              <AlertDescription className="text-xs leading-relaxed">
                {m.truncatedNotice
                  .replace("{max}", String(CLIP_MERGE_MAX))
                  .replace("{total}", String(truncatedTotal))}
              </AlertDescription>
            </Alert>
          )}

          {hasMixedAspect && (
            <Alert>
              <Info aria-hidden="true" className="size-4" />
              <AlertDescription className="text-xs leading-relaxed">
                {m.mixedAspectNotice.replace("{aspect}", firstAspect)}
              </AlertDescription>
            </Alert>
          )}
        </section>

        <div className="grid grid-cols-1 gap-4 border-t border-border pt-4 sm:grid-cols-2">
          <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="merge-clips-title">{m.titleLabel}</FieldLabel>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {title.length}/{CLIP_MERGE_TITLE_MAX}
              </span>
            </div>
            <Input
              id="merge-clips-title"
              type="text"
              maxLength={CLIP_MERGE_TITLE_MAX}
              disabled={isMerging}
              placeholder={m.titlePlaceholder}
              value={title}
              onChange={(event) => setTitle(event.target.value.slice(0, CLIP_MERGE_TITLE_MAX))}
              className="min-h-11 bg-background sm:min-h-9"
            />
          </Field>

          <Field>
            <FieldLabel htmlFor="merge-clips-workspace">{m.workspaceLabel}</FieldLabel>
            <Select
              value={workspaceId ?? UNCATEGORIZED_VALUE}
              disabled={isMerging}
              onValueChange={(value) =>
                setWorkspaceId(value === UNCATEGORIZED_VALUE ? null : value)
              }
            >
              <SelectTrigger
                id="merge-clips-workspace"
                className="min-h-11 w-full bg-background sm:min-h-9"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                <SelectItem value={UNCATEGORIZED_VALUE} className="min-h-11 sm:min-h-8">
                  <span className="inline-flex items-center gap-2">
                    <Inbox aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                    <span>{t.workspaces.uncategorized}</span>
                  </span>
                </SelectItem>
                {workspaces.map((ws) => {
                  const dot = workspaceColorDotClass(ws.color)
                  const Icon = workspaceIconComponent(ws.icon)
                  return (
                    <SelectItem key={ws.id} value={ws.id} className="min-h-11 sm:min-h-8">
                      <span className="inline-flex items-center gap-2">
                        {dot ? (
                          <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dot)} />
                        ) : (
                          <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate">{ws.name}</span>
                      </span>
                    </SelectItem>
                  )
                })}
              </SelectContent>
            </Select>
          </Field>
        </div>

        <section className="space-y-4 border-t border-border pt-4">
          {anyIntroCard && (
            <fieldset className="space-y-2.5" disabled={isMerging || hasNewHook}>
              <legend className="text-sm font-medium text-foreground">
                {m.introHookModeLabel}
              </legend>
              <RadioGroup
                value={effectiveIntroMode}
                onValueChange={(value) => {
                  if (value === "strip_all" || value === "keep_first") {
                    setIntroHookMode(value)
                  }
                }}
                disabled={isMerging || hasNewHook}
                className="grid grid-cols-1 gap-2"
              >
                <label
                  htmlFor="merge-intro-strip-all"
                  className={cn(
                    "flex min-h-11 items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors",
                    effectiveIntroMode === "strip_all"
                      ? "border-primary bg-secondary/45"
                      : "border-border bg-card hover:bg-secondary/25",
                    (isMerging || hasNewHook) && "opacity-65",
                  )}
                >
                  <RadioGroupItem
                    id="merge-intro-strip-all"
                    value="strip_all"
                    className="mt-0.5"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-foreground">
                      {m.introHookStripAll}
                    </span>
                    <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                      {m.introHookStripAllHint}
                    </span>
                  </span>
                </label>

                <label
                  htmlFor="merge-intro-keep-first"
                  className={cn(
                    "flex min-h-11 items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors",
                    effectiveIntroMode === "keep_first"
                      ? "border-primary bg-secondary/45"
                      : "border-border bg-card hover:bg-secondary/25",
                    (isMerging || hasNewHook) && "opacity-60",
                  )}
                >
                  <RadioGroupItem
                    id="merge-intro-keep-first"
                    value="keep_first"
                    className="mt-0.5"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-foreground">
                      {m.introHookKeepFirst}
                    </span>
                    <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                      {m.introHookKeepFirstHint}
                    </span>
                  </span>
                </label>
              </RadioGroup>
              {hasNewHook && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {m.introHookReplacedHint}
                </p>
              )}
            </fieldset>
          )}

          {anyLiveOverlay && (
            <Alert>
              <Info aria-hidden="true" className="size-4" />
              <AlertDescription className="text-xs leading-relaxed">
                {m.liveOverlayNotice}
              </AlertDescription>
            </Alert>
          )}

          <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="merge-clips-hook-text">{m.newHookLabel}</FieldLabel>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {hookText.length}/{CLIP_MERGE_HOOK_TEXT_MAX}
              </span>
            </div>
            <Input
              id="merge-clips-hook-text"
              type="text"
              maxLength={CLIP_MERGE_HOOK_TEXT_MAX}
              disabled={isMerging}
              placeholder={m.newHookPlaceholder}
              aria-describedby="merge-clips-hook-hint"
              value={hookText}
              onChange={(event) =>
                setHookText(event.target.value.slice(0, CLIP_MERGE_HOOK_TEXT_MAX))
              }
              className="min-h-11 bg-background sm:min-h-9"
            />
            <FieldDescription id="merge-clips-hook-hint">{m.newHookHint}</FieldDescription>
          </Field>

          {hasNewHook && (
            <div className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-secondary/20 p-3 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="merge-hook-template" className="text-xs">
                  {m.hookTemplateLabel}
                </FieldLabel>
                <Select
                  value={hookTemplate}
                  disabled={isMerging}
                  onValueChange={(value) => setHookTemplate(value as HookTemplate)}
                >
                  <SelectTrigger
                    id="merge-hook-template"
                    className="min-h-11 w-full bg-background text-xs sm:min-h-9"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" className="max-h-72">
                    {HOOK_TEMPLATES.map((tpl) => (
                      <SelectItem key={tpl} value={tpl} className="min-h-11 text-xs sm:min-h-8">
                        <span className="inline-flex items-center gap-2">
                          <HookTemplateSwatch template={tpl} />
                          <span className="truncate">{st[tpl]}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>

              <Field>
                <FieldLabel htmlFor="merge-hook-entrance" className="text-xs">
                  {m.hookEntranceLabel}
                </FieldLabel>
                <Select
                  value={hookMotion.entrance}
                  disabled={isMerging}
                  onValueChange={(value) =>
                    setHookMotion((prev) => ({ ...prev, entrance: value as HookMotionPreset }))
                  }
                >
                  <SelectTrigger
                    id="merge-hook-entrance"
                    className="min-h-11 w-full bg-background text-xs sm:min-h-9"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    {HOOK_MOTION_PRESETS.map((preset) => (
                      <SelectItem key={preset} value={preset} className="min-h-11 text-xs sm:min-h-8">
                        {t.hookMotionNames[preset]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>

              <Field>
                <FieldLabel htmlFor="merge-hook-exit" className="text-xs">
                  {m.hookExitLabel}
                </FieldLabel>
                <Select
                  value={hookMotion.exit}
                  disabled={isMerging}
                  onValueChange={(value) =>
                    setHookMotion((prev) => ({ ...prev, exit: value as HookMotionPreset }))
                  }
                >
                  <SelectTrigger
                    id="merge-hook-exit"
                    className="min-h-11 w-full bg-background text-xs sm:min-h-9"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    {HOOK_MOTION_PRESETS.map((preset) => (
                      <SelectItem key={preset} value={preset} className="min-h-11 text-xs sm:min-h-8">
                        {t.hookMotionNames[preset]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
          )}
        </section>

        {isMerging && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-start gap-2.5 rounded-lg border border-border bg-secondary/40 px-3.5 py-3 text-sm text-foreground"
          >
            <LoaderCircle
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none"
            />
            <div className="min-w-0">
              <p className="font-medium">{m.mergingStatus}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{m.mergingHint}</p>
            </div>
          </div>
        )}
      </div>

      <ResponsiveDialogFooter className="border-t border-border bg-card px-4 py-3 sm:px-6">
        <Button
          type="button"
          variant="outline"
          onClick={onClose}
          className="min-h-11 sm:min-h-9"
        >
          {t.cancelAction}
        </Button>
        <Button
          type="submit"
          disabled={!canSubmit}
          aria-busy={isMerging}
          className="min-h-11 gap-1.5 sm:min-h-9"
        >
          {isMerging ? (
            <LoaderCircle
              aria-hidden="true"
              className="size-4 animate-spin motion-reduce:animate-none"
            />
          ) : (
            <Layers aria-hidden="true" className="size-4" />
          )}
          <span>
            {isMerging
              ? m.mergingStatus
              : m.submitAction.replace("{count}", String(clips.length))}
          </span>
        </Button>
      </ResponsiveDialogFooter>
    </form>
  )
}
