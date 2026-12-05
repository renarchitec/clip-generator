import { ArrowDownToLine, Check, ChevronDown, ChevronUp, CircleCheck, Clock, Copy, ExternalLink, Eye, Film, Flame, FolderOpen, Heart, Info, LoaderCircle, Lock, MessageCircle, MoreVertical, Pencil, Play, RefreshCw, Send, Trash2, Volume2, VolumeX, X } from "lucide-react"
import { useRuntime } from "@/lib/use-runtime"
import { apiUrl, isDesktopBuild, revealClipInFinder } from "@/lib/desktop"
import { Link } from "@tanstack/react-router"
import { Children, createContext, isValidElement, useContext, useEffect, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { api, linkedRemoteClipId, resolveClipWorkspaceId, trackUserEvent, type ApiError, type RecentClip } from "@/lib/api"
import { useWorkspaceUser } from "@/lib/demo-context"
import { CaptionRegenerationControls, copyCaptionText, formatSocialCaption, useCaptionRegeneration, withCaptionCta } from "@/components/caption-controls"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from "@/components/ui/drawer"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useClipPoster } from '@/hooks/use-clip-poster'
import { invalidatePublicationSummaries, useDesktopClipPublications } from "@/hooks/use-desktop-clip-publications"
import { useEditorRenderState } from '@/hooks/use-editor-renders'
import { PreviewFrame } from './preview-frame'
import { useIsMobile } from "@/hooks/use-mobile"
import type { ActiveEditorRender } from "@/lib/clip-editor"
import { formatScheduledDateTime, sourceLabel } from "@/lib/format"
import { formatCompactCount, formatExactCount, summarizeClipViews } from "@/lib/format-views"
import { useLanguage, useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import { clearDesktopClipRemoteLink, isUploadingPublication, metricsErrorMessage, publicationsKey, PublishDialog, refreshClipPublicationMetrics, type ClipPublication, type PublicationResponse } from "@/components/publish-dialog"
import { InstagramMark, TikTokMark, YouTubeMark, type SocialPlatform } from "@/components/social-accounts"
import { MoveClipWorkspaceMenu, WorkspaceBadge } from "@/components/workspace-switcher"
import { useWorkspaces, workspaceColorDotClass } from "@/lib/workspaces"

export type ClipCardData = Omit<RecentClip, "createdAt"> & { downloadedAt?: string | null }

export type ClipFeedItem = { clip: ClipCardData; meta: string; index?: number }

/** Ordered sibling clips, supplied automatically by grids and carousels. */
export const ClipFeedContext = createContext<{
  items: ClipFeedItem[]
  publicationsFor: (clip: ClipCardData) => ClipPublication[] | undefined
} | null>(null)

export function ClipFeedProvider({ items, children }: { items: ClipFeedItem[]; children: React.ReactNode }) {
  const summaries = useDesktopClipPublications(items.map(({ clip }) => clip))
  const publicationsFor = (clip: ClipCardData) => {
    if (!isDesktopBuild()) return clip.publications
    const remoteId = linkedRemoteClipId(clip)
    return remoteId && summaries && Object.hasOwn(summaries, remoteId) ? summaries[remoteId] : undefined
  }
  return <ClipFeedContext.Provider value={{ items, publicationsFor }}>{children}</ClipFeedContext.Provider>
}

function feedItemsFromChildren(children: React.ReactNode): ClipFeedItem[] {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement<{ clip?: ClipCardData; meta?: string; index?: number }>(child)) return []
    const clip = child.props?.clip
    if (!clip?.id) return []
    return [{ clip, meta: typeof child.props?.meta === "string" ? child.props.meta : "", index: typeof child.props?.index === "number" ? child.props.index : undefined }]
  })
}

function shortDuration(seconds: number) {
  const total = Math.max(0, Math.round(seconds))
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return minutes ? (rest ? `${minutes}m ${rest}s` : `${minutes}m`) : `${rest}s`
}

function formatTimecode(seconds: number) {
  const total = Math.max(0, Math.round(seconds))
  return `${Math.floor(total / 60).toString().padStart(2, "0")}:${(total % 60).toString().padStart(2, "0")}`
}

function formatElapsed(seconds: number | undefined) {
  const total = Math.max(0, Math.round(seconds ?? 0))
  return `${Math.floor(total / 60).toString().padStart(2, "0")}:${(total % 60).toString().padStart(2, "0")}`
}

function stageLabel(t: ReturnType<typeof useT>, stage: string | undefined) {
  if (!stage) return ""
  const stages = t.stages as Record<string, string>
  return stages[stage] ?? stage
}

export function clipAspectClass(aspectRatio: ClipCardData["job"]["aspectRatio"]) {
  return aspectRatio === "9:16" ? "aspect-[9/16]" : aspectRatio === "1:1" ? "aspect-square" : "aspect-video"
}

/** "Rendering edit" status. The visible chip is hidden from assistive tech; one polite live region announces it. */
function RenderingEditBadge({ render, className }: { render: ActiveEditorRender | null; className?: string }) {
  const t = useT()
  const progress = render?.progress
  const detail = progress
    ? `${stageLabel(t, progress.stage)} · ${progress.percent}% · ${formatElapsed(progress.elapsedSec)}`
    : null
  return <>
    <span role="status" aria-live="polite" className="sr-only">{render ? t.renderingEdit : ""}</span>
    {render && <span
      aria-hidden="true"
      title={detail ? `${t.renderingEdit}: ${detail}` : t.renderingEdit}
      className={cn("inline-flex min-h-[22px] items-center gap-1.5 rounded-full border border-white/20 bg-black/80 px-2 py-0.5 text-[10px] font-semibold leading-none text-white shadow-sm backdrop-blur-sm", className)}
    >
      <LoaderCircle className="size-3 animate-spin text-accent motion-reduce:animate-none"/>
      <span className="line-clamp-1">{detail ?? t.renderingEdit}</span>
    </span>}
  </>
}

export function ClipCardGrid({ aspectRatio, children, className = "", ...props }: { aspectRatio: ClipCardData["job"]["aspectRatio"]; children: React.ReactNode; className?: string; "aria-label"?: string }) {
  const feed = useContext(ClipFeedContext)
  const columns = aspectRatio === "16:9"
    ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5"
    : aspectRatio === "1:1"
      ? "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7"
      : "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-8"
  const grid = <div {...props} className={`grid items-start ${columns} gap-x-3 gap-y-5 sm:gap-4 ${className}`}>{children}</div>
  return feed ? grid : <ClipFeedProvider items={feedItemsFromChildren(children)}>{grid}</ClipFeedProvider>
}

export function ClipCard({
  clip,
  meta,
  downloaded = false,
  index,
  frame,
  selectable = false,
  selectionMode = false,
  selected = false,
  onToggleSelect,
}: {
  clip: ClipCardData
  meta: string
  downloaded?: boolean
  index?: number
  /** Force one media frame (e.g. mixed-ratio library) */
  frame?: "uniform"
  selectable?: boolean
  selectionMode?: boolean
  selected?: boolean
  onToggleSelect?: (clipId: string) => void
}) {
  const t = useT()
  const { isDesktop, publishEnabled } = useRuntime()
  const feed = useContext(ClipFeedContext)
  const { isDemo } = useWorkspaceUser()
  const { activeWorkspaceId, workspacesById } = useWorkspaces()
  const clipWorkspaceId = resolveClipWorkspaceId(clip)
  const clipWorkspace = clipWorkspaceId ? workspacesById.get(clipWorkspaceId) ?? null : null
  const clipWorkspaceDot = clipWorkspace ? workspaceColorDotClass(clipWorkspace.color) : null
  const isMobile = useIsMobile()
  const { language } = useLanguage()
  const poster = useClipPoster(clip.id)
  const editRender = useEditorRenderState(clip.id)
  const [playerOpen, setPlayerOpen] = useState(false)
  const [actionsOpen, setActionsOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const openPlayer = () => setPlayerOpen(true)
  const handlePublishClick = (source: string) => {
    if (isDemo) {
      trackUserEvent("locked_feature_clicked", { feature: "publish", source })
      toast.info(t.demoPublishLocked)
      return
    }
    setPublishOpen(true)
  }
  const client = useQueryClient()
  const remove = useMutation({
    mutationFn: () => api(`/clips/${clip.id}`, { method: "DELETE" }),
    onSuccess: () => {
      setConfirmOpen(false)
      setPlayerOpen(false)
      setActionsOpen(false)
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["clips", "recent"] })
      toast.success(t.clipDeleted)
    },
    onError: () => toast.error(t.clipDeleteFailed),
  })
  const title = clip.title || `${t.clip} ${index === undefined ? "" : index + 1}`.trim()
  const duration = Math.max(0, clip.endSec - clip.startSec)
  const publications = feed ? feed.publicationsFor(clip) : clip.publications
  const viewsSummary = summarizeClipViews(publications)
  const isDownloaded = Boolean(downloaded || clip.downloadedAt)
  const hookText = clip.hookText?.trim() ?? ""
  const showHookText = Boolean(hookText && hookText.toLowerCase() !== title.trim().toLowerCase())

  return <article className={cn(
    "clip-card group relative isolate min-w-0 overflow-hidden rounded-lg border border-border bg-card",
    frame === "uniform" ? "aspect-[9/16]" : clipAspectClass(clip.job.aspectRatio),
    selectionMode && selected && "border-accent ring-2 ring-accent ring-offset-2 ring-offset-background",
  )}>
    <video poster={poster.url} src={poster.fallback ? apiUrl(`/clips/${clip.id}/stream`) : undefined} preload="metadata" muted playsInline tabIndex={-1} aria-hidden="true" className="absolute inset-0 size-full bg-black object-contain"/>
    <button
      type="button"
      onClick={selectionMode ? () => onToggleSelect?.(clip.id) : openPlayer}
      aria-label={selectionMode ? `${selected ? t.workspaces.bulkDeselectClip : t.workspaces.bulkSelectClip}: ${title}` : `${t.playClip}: ${title}`}
      aria-pressed={selectionMode ? selected : undefined}
      className="absolute inset-0 z-[1] grid size-full place-items-center text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {selectionMode && selected && <span aria-hidden="true" className="pointer-events-none absolute inset-0 bg-accent/10" />}
      {!selectionMode && (
        <span className="clip-card-play grid size-11 place-items-center rounded-full border border-accent/60 bg-background/75 text-primary shadow-lg backdrop-blur-sm transition duration-150 group-hover:scale-105 group-hover:ring-4 group-hover:ring-accent/20"><Play className="ml-0.5 size-[18px] fill-current"/></span>
      )}
      <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black via-black/80 to-transparent px-3 pb-3 pt-16 text-left text-white"><span className="line-clamp-2 block min-h-10 text-xs font-semibold leading-5 sm:text-sm">{title}</span><span className="mt-1 line-clamp-2 block text-[10px] leading-4 text-white/80 sm:text-xs">{meta}</span>{activeWorkspaceId === "all" && clipWorkspace && <span className="mt-1 flex items-center gap-1.5 text-[10px] leading-4 text-white/75">{clipWorkspaceDot && <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", clipWorkspaceDot)} />}<span className="truncate">{clipWorkspace.name}</span></span>}</span>
    </button>
    <div className="pointer-events-none absolute left-2 right-12 top-2 z-[2] flex flex-col items-start gap-1.5 sm:right-2">
      <span className="flex flex-wrap items-center gap-1">
        <span className="rounded-full border border-accent/40 bg-accent/90 px-2 py-1 font-mono text-[10px] font-semibold tabular-nums text-accent-foreground shadow-sm">{shortDuration(duration)}</span>
        {typeof clip.viralScore === "number" && <ViralScorePill score={clip.viralScore} />}
        {isDownloaded && (
          <span title={t.downloaded} className="inline-flex h-[22px] items-center justify-center rounded-full border border-accent/40 bg-background/85 px-1.5 text-primary shadow-sm sm:hidden">
            <CircleCheck aria-hidden="true" className="size-3.5"/>
            <span className="sr-only">{t.downloaded}</span>
          </span>
        )}
      </span>
      <PublishBadge publications={publications} onPlay={selectionMode ? undefined : openPlayer} interactive={!selectionMode}/>
      <RenderingEditBadge render={editRender}/>
      {publishEnabled && viewsSummary.totalViews !== null && (
        selectionMode ? (
          <span
            aria-hidden="true"
            className="inline-flex h-[22px] items-center gap-1 rounded-full border border-white/15 bg-black/60 px-2 font-mono text-[10px] font-semibold tabular-nums text-white shadow-sm backdrop-blur-sm"
          >
            <Eye aria-hidden="true" className="size-3 text-white/85"/>
            {formatCompactCount(viewsSummary.totalViews)}
          </span>
        ) : (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                if (isMobile) setActionsOpen(true)
                else setPlayerOpen(true)
              }}
              aria-label={`${t.totalViews}: ${formatExactCount(viewsSummary.totalViews, language)}`}
              className="pointer-events-auto inline-flex h-[22px] items-center gap-1 rounded-full border border-white/15 bg-black/60 px-2 font-mono text-[10px] font-semibold tabular-nums text-white shadow-sm backdrop-blur-sm transition-colors hover:border-white/30 hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Eye aria-hidden="true" className="size-3 text-white/85"/>
              {formatCompactCount(viewsSummary.totalViews)}
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom" align="start" className="flex-col items-stretch gap-1.5 p-2.5">
            <div className="flex items-center justify-between gap-4 border-b border-background/15 pb-1.5">
              <span className="text-[11px] font-medium opacity-80">{t.totalViews}</span>
              <span className="font-mono text-xs font-semibold tabular-nums">{formatExactCount(viewsSummary.totalViews, language)}</span>
            </div>
            <div className="space-y-1">
              {viewsSummary.byPlatform.map((entry) => (
                <div key={entry.platform} className="flex items-center justify-between gap-4 text-[11px]">
                  <span className="flex items-center gap-1.5">
                    <PlatformMark platform={entry.platform} className="size-3.5 shrink-0 [&_.fill-foreground]:fill-background"/>
                    <span>{t.socialPlatforms[entry.platform]}</span>
                  </span>
                  <span className="font-mono tabular-nums opacity-90">
                    {entry.viewCount !== null ? formatExactCount(entry.viewCount, language) : "—"}
                  </span>
                </div>
              ))}
            </div>
          </TooltipContent>
        </Tooltip>
        )
      )}
    </div>
    {selectionMode ? (
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute right-2 top-2 z-[4] grid size-6 place-items-center rounded-md border-2 shadow-md transition-colors motion-reduce:transition-none",
          selected
            ? "border-accent bg-accent text-accent-foreground"
            : "border-white/85 bg-black/55 text-transparent backdrop-blur-xs",
        )}
      >
        <Check className="size-3.5 stroke-[3]" />
      </span>
    ) : (
      <>
        {isDownloaded && <span title={t.downloaded} className="absolute right-2 top-2 z-[2] hidden size-7 items-center justify-center rounded-full border border-accent/40 bg-background/85 text-primary shadow-sm transition-opacity duration-150 group-focus-within:opacity-0 group-hover:opacity-0 sm:inline-flex"><CircleCheck aria-hidden="true" className="size-4"/><span className="sr-only">{t.downloaded}</span></span>}
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            setActionsOpen(true)
          }}
          aria-label={`${t.moreActions}: ${title}`}
          className="absolute right-1.5 top-1.5 z-[3] grid size-9 place-items-center rounded-full border border-white/20 bg-black/60 text-white shadow-md backdrop-blur-sm transition-colors active:bg-black/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:hidden"
        >
          <MoreVertical aria-hidden="true" className="size-4"/>
        </button>
        <div className="clip-card-actions absolute right-2 top-2 z-[3] hidden max-w-[calc(100%-1rem)] -translate-y-1 flex-wrap items-center justify-end gap-0.5 rounded-md border border-white/20 bg-black/65 p-0.5 text-white opacity-0 shadow-lg backdrop-blur-sm transition duration-150 focus-within:translate-y-0 focus-within:opacity-100 group-hover:translate-y-0 group-hover:opacity-100 sm:flex">
          {selectable && onToggleSelect && (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                onToggleSelect(clip.id)
              }}
              aria-label={`${t.workspaces.bulkSelectClip}: ${title}`}
              title={t.workspaces.bulkSelectClip}
              className="grid size-7 shrink-0 place-items-center rounded-md text-white transition-colors hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span aria-hidden="true" className="size-3.5 rounded-[3px] border-[1.75px] border-current" />
            </button>
          )}
          <a href={apiUrl(`/clips/${clip.id}/download`)} download aria-label={`${t.download}: ${title}`} title={t.download} className="grid size-7 shrink-0 place-items-center rounded-md text-white transition-colors hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"><ArrowDownToLine className="size-3.5"/></a>
          {publishEnabled && <button type="button" onClick={() => handlePublishClick("clip_card_hover")} aria-label={`${t.publish}: ${title}`} title={isDemo ? t.demoLockedBadge : t.publish} className="grid size-7 shrink-0 place-items-center rounded-md text-white transition-colors hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">{isDemo ? <Lock className="size-3.5"/> : <Send className="size-3.5"/>}</button>}
          {isDesktop && <button type="button" onClick={() => void revealClipInFinder(clip.id).catch(() => toast.error(t.desktop.revealFailed))} aria-label={`${t.desktop.showInFinder}: ${title}`} title={t.desktop.showInFinder} className="grid size-7 shrink-0 place-items-center rounded-md text-white transition-colors hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"><FolderOpen aria-hidden="true" className="size-3.5"/></button>}
          <button type="button" onClick={() => setConfirmOpen(true)} disabled={remove.isPending} aria-label={`${t.deleteClip}: ${title}`} title={t.deleteClip} className="grid size-7 shrink-0 place-items-center rounded-md text-white transition-colors hover:bg-destructive/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive disabled:opacity-50"><Trash2 className="size-3.5"/></button>
        </div>
      </>
    )}

    {/* Mobile Clip Actions & Details Drawer */}
    <Drawer open={actionsOpen} onOpenChange={setActionsOpen}>
      <DrawerContent className="flex max-h-[88dvh] flex-col overflow-hidden pb-0">
        <DrawerHeader className="shrink-0 border-b border-border px-4 py-3.5 text-left">
          <DrawerTitle className="line-clamp-2 font-display text-base font-semibold leading-snug">{title}</DrawerTitle>
          <DrawerDescription asChild>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <Badge variant="secondary" className="h-5 font-mono text-[11px] font-medium tabular-nums">
                {shortDuration(duration)}
              </Badge>
              {typeof clip.viralScore === "number" && <ViralScorePill score={clip.viralScore} surface="card" />}
              {isDownloaded && (
                <Badge variant="outline" className="h-5 gap-1 text-[11px]">
                  <CircleCheck aria-hidden="true" className="size-3 text-accent"/>
                  {t.downloaded}
                </Badge>
              )}
              {clipWorkspaceId && <WorkspaceBadge workspaceId={clipWorkspaceId} />}
              {meta && <span className="truncate">{meta}</span>}
            </div>
          </DrawerDescription>
        </DrawerHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {showHookText && (
            <div className="rounded-lg border border-border bg-muted/35 px-3 py-2.5 text-xs">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t.hookLabel}</span>
              <p className="mt-1 italic leading-5 text-foreground">“{hookText}”</p>
            </div>
          )}

          {viewsSummary.hasPublished && (
            <div className="space-y-2 rounded-xl border border-border bg-muted/20 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium uppercase tracking-[.06em] text-muted-foreground">{t.viewStats}</span>
                {viewsSummary.totalViews !== null && (
                  <span className="inline-flex items-center gap-1 font-mono text-xs font-semibold tabular-nums text-foreground">
                    <Eye aria-hidden="true" className="size-3.5 text-muted-foreground"/>
                    {formatExactCount(viewsSummary.totalViews, language)}
                  </span>
                )}
              </div>
              <div className="divide-y divide-border/70">
                {viewsSummary.byPlatform.map((entry) => (
                  <div key={entry.platform} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-1 last:pb-0 text-xs">
                    <span className="flex items-center gap-2 font-medium text-foreground">
                      <PlatformMark platform={entry.platform} className="size-4 shrink-0"/>
                      {t.socialPlatforms[entry.platform]}
                    </span>
                    {entry.viewCount !== null ? (
                      <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums text-muted-foreground">
                        <span className="inline-flex items-center gap-1 text-foreground">
                          <Eye aria-hidden="true" className="size-3 text-muted-foreground"/>
                          {formatExactCount(entry.viewCount, language)}
                        </span>
                        {entry.likeCount !== null && (
                          <span className="inline-flex items-center gap-1">
                            <Heart aria-hidden="true" className="size-3"/>
                            {formatExactCount(entry.likeCount, language)}
                          </span>
                        )}
                        {entry.commentCount !== null && (
                          <span className="inline-flex items-center gap-1">
                            <MessageCircle aria-hidden="true" className="size-3"/>
                            {formatExactCount(entry.commentCount, language)}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="text-muted-foreground">{entry.metricsError ? metricsErrorMessage(entry.metricsError, t) : t.statsPending}</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2">
            <Button
              type="button"
              variant="default"
              className="min-h-11 w-full justify-start gap-3 px-4 text-sm"
              onClick={() => {
                setActionsOpen(false)
                setPlayerOpen(true)
              }}
            >
              <Play aria-hidden="true" className="size-4 fill-current"/>
              {t.playClip}
            </Button>
            {publishEnabled && (
              <Button
                type="button"
                variant="secondary"
                className="min-h-11 w-full justify-start gap-3 px-4 text-sm"
                onClick={() => {
                  setActionsOpen(false)
                  handlePublishClick("clip_drawer")
                }}
              >
                {isDemo ? <Lock aria-hidden="true" className="size-4"/> : <Send aria-hidden="true" className="size-4"/>}
                {t.publish}
                {isDemo && <Badge variant="outline" className="ml-auto font-mono text-[10px]">{t.demoLockedBadge}</Badge>}
              </Button>
            )}
            <Button asChild variant="outline" className="min-h-11 w-full justify-start gap-3 px-4 text-sm">
              <a href={apiUrl(`/clips/${clip.id}/download`)} download onClick={() => setActionsOpen(false)}>
                <ArrowDownToLine aria-hidden="true" className="size-4"/>
                {t.download}
              </a>
            </Button>
            {isDesktop && (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 w-full justify-start gap-3 px-4 text-sm"
                onClick={() => {
                  setActionsOpen(false)
                  void revealClipInFinder(clip.id).catch(() => toast.error(t.desktop.revealFailed))
                }}
              >
                <FolderOpen aria-hidden="true" className="size-4"/>
                {t.desktop.showInFinder}
              </Button>
            )}
            <Button asChild variant="outline" className="min-h-11 w-full justify-start gap-3 px-4 text-sm">
              <Link to="/clips/$clipId/edit" params={{ clipId: clip.id }} onClick={() => setActionsOpen(false)}>
                <Pencil aria-hidden="true" className="size-4"/>
                Edit clip
              </Link>
            </Button>
            <Button asChild variant="outline" className="min-h-11 w-full justify-start gap-3 px-4 text-sm">
              <Link to="/jobs/$jobId" params={{ jobId: clip.job.id }} onClick={() => setActionsOpen(false)}>
                <ExternalLink aria-hidden="true" className="size-4"/>
                {t.openJob}
              </Link>
            </Button>
            <MoveClipWorkspaceMenu clipId={clip.id} workspaceId={clipWorkspaceId} variant="row" />
            <Button
              type="button"
              variant="ghost"
              disabled={remove.isPending}
              className="min-h-11 w-full justify-start gap-3 px-4 text-sm text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => {
                setActionsOpen(false)
                setConfirmOpen(true)
              }}
            >
              <Trash2 aria-hidden="true" className="size-4"/>
              {t.deleteClip}
            </Button>
          </div>
        </div>
      </DrawerContent>
    </Drawer>

    <ClipPlayerDialog clip={clip} open={playerOpen} onOpenChange={setPlayerOpen} meta={meta}/>
    {publishEnabled && <PublishDialog clip={clip} open={publishOpen} onOpenChange={setPublishOpen}/>}
    <AlertDialog open={confirmOpen} onOpenChange={(open) => { if (!remove.isPending) setConfirmOpen(open) }}>
      <AlertDialogContent>
        <AlertDialogHeader><AlertDialogTitle>{t.deleteClipTitle}</AlertDialogTitle><AlertDialogDescription>{t.deleteClipDescription}</AlertDialogDescription></AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>{t.cancel}</AlertDialogCancel>
          <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" disabled={remove.isPending} onClick={(event) => { event.preventDefault(); remove.mutate() }}>{remove.isPending && <LoaderCircle aria-hidden="true" className="mr-2 size-4 animate-spin"/>}{t.confirmDelete}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </article>
}

export function ClipPlayerDialog({ clip, onOpenChange, open, meta, onDelete, onPublish }: { clip: ClipCardData | null; open: boolean; onOpenChange: (open: boolean) => void; meta?: string; onDelete?: () => void; onPublish?: () => void }) {
  const t = useT()
  const { isDesktop, publishEnabled } = useRuntime()
  const { isDemo } = useWorkspaceUser()
  const isMobile = useIsMobile()
  const { language } = useLanguage()
  const client = useQueryClient()
  const feed = useContext(ClipFeedContext)?.items ?? []
  const [activeClipId, setActiveClipId] = useState(clip?.id ?? "")
  const [muted, setMuted] = useState(false)
  const [playing, setPlaying] = useState(true)
  const [currentTime, setCurrentTime] = useState(0)
  const [mediaDuration, setMediaDuration] = useState(0)
  const [bufferedTime, setBufferedTime] = useState(0)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [publishClipId, setPublishClipId] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)
  const touchStartY = useRef<number | null>(null)
  const suppressClick = useRef(false)

  const activeIndex = feed.findIndex((item) => item.clip.id === activeClipId)
  const activeItem = activeIndex >= 0 ? feed[activeIndex] : null
  const activeClip = activeItem?.clip ?? clip
  const publishClip = publishClipId === activeClip?.id ? activeClip : null
  const poster = useClipPoster(open ? activeClip?.id : undefined)
  const editRender = useEditorRenderState(activeClip?.id)
  const activeMeta = activeItem?.meta ?? meta
  const fallbackDuration = activeClip ? Math.max(0, activeClip.endSec - activeClip.startSec) : 0
  const seekDuration = mediaDuration || fallbackDuration || 1
  const playedPercent = Math.min(100, (currentTime / seekDuration) * 100)
  const bufferedPercent = Math.min(100, (bufferedTime / seekDuration) * 100)
  const trackFill = Math.max(playedPercent, bufferedPercent)
  const canNavigate = feed.length > 1
  const position = activeIndex >= 0 ? activeIndex + 1 : undefined
  const title = activeClip?.title || t.clip
  const timeRange = activeClip ? `${formatTimecode(activeClip.startSec)}–${formatTimecode(activeClip.endSec)}` : ""
  const metaLabel = activeMeta && activeMeta !== timeRange ? activeMeta : activeClip ? sourceLabel(activeClip.job.url) : ""
  const showTimeRange = Boolean(timeRange && !metaLabel.includes(timeRange))
  const tiktokCopy = activeClip?.platformCaptions?.tiktok
  const tiktokPinnedComment = tiktokCopy?.pinnedComment?.trim()
  const captionText = withCaptionCta(tiktokCopy?.caption?.trim() || activeClip?.caption?.trim() || "", tiktokCopy?.ctaLine)
  const hookText = activeClip?.hookText?.trim() ?? ""
  const showHookText = Boolean(hookText && hookText.toLowerCase() !== title.trim().toLowerCase())
  const tags = (tiktokCopy?.hashtags ?? activeClip?.hashtags ?? []).map((tag) => tag.trim().replace(/^#+/, "")).filter(Boolean)
  const hasCaption = Boolean(captionText || tags.length)

  const localClipId = activeClip?.id
  const regenerate = useCaptionRegeneration(localClipId ?? "")
  const remoteClipId = isDesktop ? linkedRemoteClipId(activeClip ?? {}) : localClipId ?? null
  const cachedPublications = useQuery({
    queryKey: publicationsKey(remoteClipId ?? ""),
    queryFn: async ({ signal }) => {
      try {
        return await api<PublicationResponse[]>(`/clips/${remoteClipId}/publications`, { signal })
      } catch (error) {
        if (!isDesktop || !localClipId || signal.aborted || (error as ApiError).status !== 404) throw error
        await clearDesktopClipRemoteLink(client, localClipId)
        return []
      }
    },
    enabled: isDesktop && publishEnabled && open && Boolean(remoteClipId),
  })
  const activePublications = remoteClipId ? cachedPublications.data ?? activeClip?.publications : undefined
  const viewsSummary = summarizeClipViews(activePublications)

  const refreshMetrics = useMutation({
    mutationFn: (id: string) => refreshClipPublicationMetrics(id),
    onSuccess: (result, id) => {
      client.setQueryData<PublicationResponse[]>(publicationsKey(id), result.publications)
      void client.invalidateQueries({ queryKey: ["clips", "recent"] })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: publicationsKey(id) })
      void invalidatePublicationSummaries(client)
      if (result.refreshed > 0) {
        toast.success(result.refreshed === 1 ? t.statsRefreshedOne : t.statsRefreshed.replace("{count}", String(result.refreshed)))
      } else {
        toast.info(t.statsUpToDate)
      }
    },
    onError: () => toast.error(t.statsRefreshFailed),
  })

  function playWithFallback(video: HTMLVideoElement) {
    video.muted = muted
    void video.play().then(() => setPlaying(true)).catch(() => {
      if (!video.muted) {
        video.muted = true
        setMuted(true)
        void video.play().then(() => setPlaying(true)).catch(() => setPlaying(false))
      } else {
        setPlaying(false)
      }
    })
  }

  useEffect(() => {
    if (open && clip?.id) setActiveClipId(clip.id)
  }, [open, clip?.id])

  useEffect(() => {
    if (!open) {
      setDetailsOpen(false)
      return
    }
    if (!activeClip) return
    setCurrentTime(0)
    setBufferedTime(0)
    setMediaDuration(0)
    setDetailsOpen(false)
    setCopied(false)
    setPlaying(true)
    const video = videoRef.current
    if (video) {
      video.currentTime = 0
      playWithFallback(video)
    }
  }, [open, activeClipId])

  useEffect(() => {
    if (!isMobile) setDetailsOpen(false)
  }, [isMobile])

  useEffect(() => {
    if (videoRef.current) videoRef.current.muted = muted
  }, [muted, activeClipId, open])

  const remove = useMutation({
    mutationFn: (id: string) => api(`/clips/${id}`, { method: "DELETE" }),
    onSuccess: (_data, id) => {
      setDeleteOpen(false)
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["clips", "recent"] })
      void client.invalidateQueries({ queryKey: ["clips"] })
      toast.success(t.clipDeleted)
      const deletedIndex = feed.findIndex((item) => item.clip.id === id)
      const next = deletedIndex >= 0 && deletedIndex < feed.length - 1 ? feed[deletedIndex + 1] : deletedIndex > 0 ? feed[deletedIndex - 1] : null
      if (next) setActiveClipId(next.clip.id)
      else onOpenChange(false)
    },
    onError: () => toast.error(t.clipDeleteFailed),
  })

  function goTo(index: number) {
    if (!canNavigate || index < 0 || index >= feed.length) return
    setActiveClipId(feed[index].clip.id)
  }

  function goPrevious() { goTo(activeIndex >= 0 ? activeIndex - 1 : -1) }
  function goNext() { goTo(activeIndex >= 0 ? activeIndex + 1 : -1) }

  function togglePlay() {
    const video = videoRef.current
    if (!video) return
    if (video.paused) void video.play().then(() => setPlaying(true)).catch(() => setPlaying(false))
    else { video.pause(); setPlaying(false) }
  }

  function toggleMute() {
    const next = !muted
    setMuted(next)
    if (videoRef.current) videoRef.current.muted = next
  }

  function seek(value: number) {
    const video = videoRef.current
    if (!video) return
    const bounded = Math.max(0, Math.min(value, seekDuration))
    video.currentTime = bounded
    setCurrentTime(bounded)
  }

  function syncBuffered(video: HTMLVideoElement) {
    if (video.buffered.length) setBufferedTime(video.buffered.end(video.buffered.length - 1))
  }

  function copyCaption() {
    if (!activeClip) return
    const text = formatSocialCaption(captionText, tags) || title
    if (!navigator.clipboard?.writeText) { toast.error(t.tiktokCopyFailed); return }
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true)
      toast.success(t.tiktokCaptionCopied)
      window.setTimeout(() => setCopied(false), 1800)
    }).catch(() => toast.error(t.tiktokCopyFailed))
  }

  function openPublish() {
    if (!activeClip) return
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause()
      setPlaying(false)
    }
    if (onPublish && !canNavigate && activeClip.id === clip?.id) { onOpenChange(false); onPublish(); return }
    if (isDemo) {
      trackUserEvent("locked_feature_clicked", { feature: "publish", source: "clip_player" })
      toast.info(t.demoPublishLocked)
      return
    }
    setPublishClipId(activeClip.id)
  }

  function openDelete() {
    if (!activeClip) return
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause()
      setPlaying(false)
    }
    if (onDelete && !canNavigate && activeClip.id === clip?.id) { onDelete(); return }
    setDeleteOpen(true)
  }

  function isTextTarget(target: EventTarget | null) {
    const element = target as HTMLElement | null
    return Boolean(element?.closest("input, textarea, select, [contenteditable='true']"))
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement | null
    const typing = isTextTarget(target)
    if (event.key === "ArrowUp" && !typing) { event.preventDefault(); goPrevious(); return }
    if (event.key === "ArrowDown" && !typing) { event.preventDefault(); goNext(); return }
    if (event.key === " " && !typing && !target?.closest("button, a")) { event.preventDefault(); togglePlay(); return }
    if ((event.key === "m" || event.key === "M") && !typing) { event.preventDefault(); toggleMute() }
  }

  function handleTouchStart(event: React.TouchEvent<HTMLDivElement>) {
    touchStartY.current = event.touches[0]?.clientY ?? null
  }

  function handleTouchEnd(event: React.TouchEvent<HTMLDivElement>) {
    const start = touchStartY.current
    touchStartY.current = null
    const end = event.changedTouches[0]?.clientY
    if (start == null || end == null) return
    const delta = end - start
    if (Math.abs(delta) <= 45) return
    suppressClick.current = true
    if (delta > 0) goPrevious()
    else goNext()
  }

  function handleStageClick() {
    if (suppressClick.current) { suppressClick.current = false; return }
    togglePlay()
  }

  if (!activeClip) return null

  const clipCaptionControls = !isDemo && (
    <div className="space-y-3">
      <CaptionRegenerationControls key={activeClip.id} clip={activeClip} regenerate={regenerate} />
      {tiktokPinnedComment && (
        <div className="space-y-1.5">
          <p className="text-xs font-medium">{t.captionTikTokPinned}</p>
          <p className="text-sm break-words">{tiktokPinnedComment}</p>
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer border-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:min-h-9 dark:border-ring"
            onClick={() => void copyCaptionText(tiktokPinnedComment, t.captionPinnedCopied, t.captionCopyFailed)}>{t.captionCopyPinned}</Button>
        </div>
      )}
    </div>
  )

  const stage = (
    <>
      {poster.url && (
        <img
          src={poster.url}
          alt=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 hidden size-full scale-110 object-cover opacity-30 blur-3xl saturate-125 md:block"
        />
      )}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 hidden bg-black/55 md:block" />

      <div
        role="button"
        tabIndex={-1}
        aria-label={playing ? t.pauseClip : t.playClip}
        onClick={handleStageClick}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={() => { touchStartY.current = null }}
        className="relative z-10 flex size-full cursor-pointer items-center justify-center focus-visible:outline-none"
      >
        <video
          key={activeClip.id}
          ref={videoRef}
          poster={poster.url}
          src={apiUrl(`/clips/${activeClip.id}/stream`)}
          autoPlay
          loop
          playsInline
          muted={muted}
          preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onLoadedMetadata={(event) => {
            const video = event.currentTarget
            if (Number.isFinite(video.duration)) setMediaDuration(video.duration)
            playWithFallback(video)
          }}
          onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
          onProgress={(event) => syncBuffered(event.currentTarget)}
          className="size-full object-contain"
        />
        {!playing && (
          <span className="pointer-events-none absolute inset-0 grid place-items-center">
            <span className="grid size-16 place-items-center rounded-full border border-white/20 bg-black/50 shadow-xl backdrop-blur-md">
              <Play className="ml-1 size-7 fill-current" />
            </span>
          </span>
        )}
      </div>

      {/* Desktop top-left close & position */}
      <div className="pointer-events-none absolute left-4 top-4 z-30 hidden items-center gap-2.5 md:flex">
        <DialogClose asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t.closePlayer}
            title={t.closePlayer}
            className="pointer-events-auto size-10 rounded-full border border-white/15 bg-black/50 text-white backdrop-blur-md hover:bg-white/15 hover:text-white focus-visible:ring-white/70"
          >
            <X className="size-4" />
          </Button>
        </DialogClose>
        <span className="inline-flex h-9 items-center gap-2 rounded-full border border-white/12 bg-black/45 px-3 font-mono text-xs tabular-nums text-white/90 backdrop-blur-md">
          <span>{shortDuration(fallbackDuration)}</span>
          {canNavigate && position !== undefined && (
            <>
              <span aria-hidden="true" className="text-white/35">·</span>
              <span className="text-white/75">{position} / {feed.length}</span>
            </>
          )}
        </span>
        <RenderingEditBadge render={editRender} className="h-9 px-3 text-xs [&>svg]:size-3.5"/>
      </div>

      {/* Desktop right-center prev/next navigation */}
      {canNavigate && (
        <div className="absolute right-4 top-1/2 z-30 hidden -translate-y-1/2 flex-col gap-3 md:flex">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={goPrevious}
            disabled={activeIndex <= 0}
            aria-label={t.previousClip}
            title={t.previousClip}
            className="size-10 rounded-full border border-white/15 bg-black/50 text-white backdrop-blur-md hover:bg-white/15 hover:text-white focus-visible:ring-white/70 disabled:opacity-25"
          >
            <ChevronUp className="size-5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={goNext}
            disabled={activeIndex >= feed.length - 1}
            aria-label={t.nextClip}
            title={t.nextClip}
            className="size-10 rounded-full border border-white/15 bg-black/50 text-white backdrop-blur-md hover:bg-white/15 hover:text-white focus-visible:ring-white/70 disabled:opacity-25"
          >
            <ChevronDown className="size-5" />
          </Button>
        </div>
      )}

      {/* Desktop bottom-right mute toggle */}
      <div className="absolute bottom-14 right-4 z-30 hidden md:flex">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={toggleMute}
          aria-label={muted ? t.unmuteClip : t.muteClip}
          title={muted ? t.unmuteClip : t.muteClip}
          className="size-10 rounded-full border border-white/15 bg-black/50 text-white backdrop-blur-md hover:bg-white/15 hover:text-white focus-visible:ring-white/70"
        >
          {muted ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
        </Button>
      </div>

      {/* Mobile compact top bar */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-30 bg-gradient-to-b from-black/75 via-black/30 to-transparent pb-10 pl-3 pr-2.5 pt-[max(0.75rem,env(safe-area-inset-top))] md:hidden">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-white/15 bg-black/55 px-2.5 font-mono text-[11px] font-medium tabular-nums text-white backdrop-blur-md">
              <span>{shortDuration(fallbackDuration)}</span>
              {canNavigate && position !== undefined && (
                <>
                  <span aria-hidden="true" className="text-white/40">·</span>
                  <span className="text-white/80">{position}/{feed.length}</span>
                </>
              )}
            </span>
            <RenderingEditBadge render={editRender} className="h-7"/>
            {viewsSummary.hasPublished && (
              <button
                type="button"
                onClick={() => setDetailsOpen(true)}
                aria-label={t.clipDetails}
                title={t.clipDetails}
                className="pointer-events-auto inline-flex h-7 items-center gap-1 rounded-full border border-white/15 bg-black/55 px-2.5 font-mono text-[11px] font-medium tabular-nums text-white backdrop-blur-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
              >
                <Eye aria-hidden="true" className="size-3.5" />
                {viewsSummary.totalViews !== null ? formatCompactCount(viewsSummary.totalViews) : t.clipDetails}
              </button>
            )}
          </div>
          <div className="pointer-events-auto flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={toggleMute}
              aria-label={muted ? t.unmuteClip : t.muteClip}
              title={muted ? t.unmuteClip : t.muteClip}
              className="size-9 rounded-full border border-white/15 bg-black/55 text-white backdrop-blur-md hover:bg-black/75 hover:text-white focus-visible:ring-white/70"
            >
              {muted ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
            </Button>
            <DialogClose asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t.closePlayer}
                title={t.closePlayer}
                className="size-9 rounded-full border border-white/15 bg-black/55 text-white backdrop-blur-md hover:bg-black/75 hover:text-white focus-visible:ring-white/70"
              >
                <X className="size-4" />
              </Button>
            </DialogClose>
          </div>
        </div>
      </div>

      {/* Mobile prev/next arrows */}
      {canNavigate && (
        <div className="absolute left-2 top-1/2 z-30 flex -translate-y-1/2 flex-col gap-1.5 md:hidden">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={goPrevious}
            disabled={activeIndex <= 0}
            aria-label={t.previousClip}
            title={t.previousClip}
            className="size-8 rounded-full border border-white/15 bg-black/55 text-white backdrop-blur-md hover:bg-black/75 hover:text-white focus-visible:ring-white/70 disabled:opacity-35"
          >
            <ChevronUp className="size-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={goNext}
            disabled={activeIndex >= feed.length - 1}
            aria-label={t.nextClip}
            title={t.nextClip}
            className="size-8 rounded-full border border-white/15 bg-black/55 text-white backdrop-blur-md hover:bg-black/75 hover:text-white focus-visible:ring-white/70 disabled:opacity-35"
          >
            <ChevronDown className="size-4" />
          </Button>
        </div>
      )}

      {/* Mobile right action rail */}
      <div className="absolute bottom-[calc(4.75rem+env(safe-area-inset-bottom))] right-2 z-30 flex w-14 flex-col items-center gap-2.5 md:hidden">
        {publishEnabled && (
          <button type="button" onClick={openPublish} aria-label={`${t.publish}: ${title}`} title={isDemo ? t.demoLockedBadge : t.publish} className="group/rail flex w-full flex-col items-center gap-1 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70">
            <span className={`grid size-11 place-items-center rounded-full border shadow-lg backdrop-blur-md transition-transform active:scale-95 ${isDemo ? "border-white/15 bg-black/55 text-white/80" : "border-accent/50 bg-accent text-accent-foreground"}`}>{isDemo ? <Lock className="size-[18px]" /> : <Send className="size-[18px]" />}</span>
            <span className="line-clamp-1 max-w-full text-center text-[10px] font-medium leading-tight text-white/90 drop-shadow">{t.publish}</span>
          </button>
        )}
        <a href={apiUrl(`/clips/${activeClip.id}/download`)} download aria-label={`${t.download}: ${title}`} title={t.download} className="flex w-full flex-col items-center gap-1 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70">
          <span className="grid size-11 place-items-center rounded-full border border-white/15 bg-black/55 text-white shadow-lg backdrop-blur-md transition-transform active:scale-95"><ArrowDownToLine className="size-[18px]" /></span>
          <span className="line-clamp-1 max-w-full text-center text-[10px] font-medium leading-tight text-white/90 drop-shadow">{t.download}</span>
        </a>
        <button type="button" onClick={() => setDetailsOpen(true)} aria-label={t.clipDetails} title={t.clipDetails} className="flex w-full flex-col items-center gap-1 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70">
          <span className="grid size-11 place-items-center rounded-full border border-white/15 bg-black/55 text-white shadow-lg backdrop-blur-md transition-transform active:scale-95"><Info className="size-[18px]" /></span>
          <span className="line-clamp-1 max-w-full text-center text-[10px] font-medium leading-tight text-white/90 drop-shadow">{t.clipDetails}</span>
        </button>
        <button type="button" onClick={openDelete} disabled={remove.isPending} aria-label={`${t.deleteClip}: ${title}`} title={t.deleteClip} className="group/rail flex w-full flex-col items-center gap-1 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/70 disabled:opacity-50">
          <span className="grid size-11 place-items-center rounded-full border border-white/15 bg-black/55 text-white shadow-lg backdrop-blur-md transition-all active:scale-95">{remove.isPending ? <LoaderCircle className="size-[18px] animate-spin" /> : <Trash2 className="size-[18px]" />}</span>
          <span className="line-clamp-1 max-w-full text-center text-[10px] font-medium leading-tight text-white/90 drop-shadow">{t.deleteClip}</span>
        </button>
      </div>

      {/* Mobile bottom caption overlay */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/95 via-black/65 to-transparent pb-[calc(4.25rem+env(safe-area-inset-bottom))] pl-3 pr-20 pt-16 md:hidden">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[10px] leading-4 text-white/75">
          <span className="line-clamp-1 min-w-0">{metaLabel}</span>
          {showTimeRange && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{timeRange}</span>
            </>
          )}
          {typeof activeClip.viralScore === "number" && <ViralScorePill score={activeClip.viralScore} />}
          {activeClip.job.aspectRatio !== "9:16" && <Badge variant="outline" className="h-5 border-white/20 bg-black/50 px-1.5 text-[10px] text-white">{activeClip.job.aspectRatio}</Badge>}
        </div>
        <h2 className="mt-1 line-clamp-2 font-display text-sm font-semibold leading-snug text-white">
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              setDetailsOpen(true)
            }}
            className="pointer-events-auto text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            {title}
          </button>
        </h2>
        {showHookText && (
          <p className="mt-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-white/15 bg-black/55 px-2 py-0.5 text-[11px] leading-4 text-white/90 backdrop-blur-sm">
            <span className="shrink-0 font-mono text-[10px] font-semibold uppercase tracking-wide text-accent">{t.hookLabel}:</span>
            <span className="line-clamp-1 min-w-0 italic">“{hookText}”</span>
          </p>
        )}
        {hasCaption && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              setDetailsOpen(true)
            }}
            className="pointer-events-auto mt-1.5 block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            <p className="line-clamp-2 text-xs leading-5 text-white/90">
              {captionText}
              {captionText && tags.length > 0 ? " " : ""}
              {tags.map((tag) => <span key={tag} className="mr-1.5 font-semibold text-accent">#{tag}</span>)}
            </p>
          </button>
        )}
      </div>

      {/* Shared bottom progress / seek bar */}
      <div
        onTouchStart={(event) => event.stopPropagation()}
        onTouchEnd={(event) => event.stopPropagation()}
        className="absolute inset-x-0 bottom-0 z-30 bg-gradient-to-t from-black/85 via-black/35 to-transparent pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-3 pr-3 pt-4 md:px-5 md:pb-3.5 md:pt-8"
      >
        <div className="flex items-center gap-2.5">
          <div className="relative flex h-8 min-w-0 flex-1 touch-none items-center py-2 md:h-6">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 h-1.5 rounded-full md:h-1"
              style={{ background: `linear-gradient(to right, var(--accent) 0%, var(--accent) ${playedPercent}%, rgba(255,255,255,.45) ${playedPercent}%, rgba(255,255,255,.45) ${trackFill}%, rgba(255,255,255,.22) ${trackFill}%, rgba(255,255,255,.22) 100%)` }}
            />
            <input
              type="range"
              min={0}
              max={seekDuration}
              step={0.1}
              value={Math.min(currentTime, seekDuration)}
              onChange={(event) => seek(Number(event.target.value))}
              aria-label={t.seekVideo}
              className="relative z-10 h-8 w-full cursor-pointer appearance-none bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-white/70 md:h-6 [&::-moz-range-thumb]:size-4 [&::-moz-range-thumb]:appearance-none [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-white [&::-moz-range-thumb]:shadow [&::-moz-range-track]:bg-transparent [&::-webkit-slider-runnable-track]:bg-transparent [&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white [&::-webkit-slider-thumb]:shadow md:[&::-moz-range-thumb]:size-3 md:[&::-webkit-slider-thumb]:size-3"
            />
          </div>
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-white/85">{formatTimecode(currentTime)} / {formatTimecode(seekDuration)}</span>
        </div>
      </div>
    </>
  )

  const desktopSidebar = (
    <>
      {/* Top creator / source header + Publish CTA (TikTok web style) */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/10 px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-full border border-white/10 bg-white/[0.06] text-white/80">
            <Film aria-hidden="true" className="size-4" />
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-white">{metaLabel || t.clip}</p>
            <p className="mt-0.5 flex items-center gap-1.5 font-mono text-xs tabular-nums text-white/50">
              {showTimeRange && <span>{timeRange}</span>}
              {showTimeRange && <span aria-hidden="true">·</span>}
              <span>{shortDuration(fallbackDuration)}</span>
            </p>
          </div>
        </div>
        {publishEnabled ? (
          <button
            type="button"
            onClick={openPublish}
            aria-label={`${t.publish}: ${title}`}
            title={isDemo ? t.demoLockedBadge : t.publish}
            className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-4 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${isDemo ? "border border-white/15 bg-white/[0.06] text-white/80 hover:bg-white/10" : "bg-accent text-accent-foreground hover:bg-accent/90"}`}
          >
            {isDemo ? <Lock aria-hidden="true" className="size-3.5" /> : <Send aria-hidden="true" className="size-3.5" />}
            <span>{t.publish}</span>
          </button>
        ) : isDesktop ? (
          <button
            type="button"
            onClick={() => void revealClipInFinder(activeClip.id).catch(() => toast.error(t.desktop.revealFailed))}
            aria-label={`${t.desktop.showInFinder}: ${title}`}
            title={t.desktop.showInFinder}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.06] px-3 text-xs font-semibold text-white/90 transition-colors hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            <FolderOpen aria-hidden="true" className="size-3.5" />
            <span>{t.desktop.showInFinder}</span>
          </button>
        ) : null}
      </div>

      {/* Scrollable clip details, quick actions & performance stats */}
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-5 py-4">
        <div className="space-y-3 rounded-xl border border-white/[0.08] bg-white/[0.03] p-4">
          <h2 className="font-display text-[15px] font-semibold leading-snug text-white">{title}</h2>

          <div className="flex flex-wrap items-center gap-1.5">
            {typeof activeClip.viralScore === "number" && <ViralScorePill score={activeClip.viralScore} />}
            {activeClip.job.aspectRatio !== "9:16" && (
              <Badge variant="outline" className="h-[22px] border-white/15 bg-white/[0.06] px-2 text-[10px] text-white/85">
                {activeClip.job.aspectRatio}
              </Badge>
            )}
            <PublishBadge publications={activePublications} />
            <MoveClipWorkspaceMenu
              clipId={activeClip.id}
              workspaceId={resolveClipWorkspaceId(activeClip)}
              variant="pill"
              surface="dark"
              className="min-h-7 h-7 px-2 text-[11px] sm:min-h-7"
            />
          </div>

          {showHookText && (
            <div className="rounded-lg border border-white/10 bg-black/35 px-3 py-2 text-xs">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-accent">{t.hookLabel}</span>
              <p className="mt-0.5 italic leading-5 text-white/90">“{hookText}”</p>
            </div>
          )}

          {hasCaption ? (
            <div className="space-y-2 text-sm leading-relaxed text-white/85">
              {captionText && <p className="whitespace-pre-line">{captionText}</p>}
              {tags.length > 0 && (
                <p className="flex flex-wrap gap-x-2 gap-y-1 text-xs">
                  {tags.map((tag) => (
                    <span key={tag} className="font-semibold text-accent">#{tag}</span>
                  ))}
                </p>
              )}
            </div>
          ) : (
            <p className="text-xs text-white/45">{t.noCaptionYet}</p>
          )}
          {clipCaptionControls && (
            <div className="dark rounded-lg bg-card p-3 text-card-foreground" onKeyDown={(event) => {
              if (event.key !== "Escape") event.stopPropagation()
            }}>
              {clipCaptionControls}
            </div>
          )}
        </div>

        {/* Horizontal TikTok-style action strip */}
        <div className="grid grid-cols-5 gap-2">
          <a
            href={apiUrl(`/clips/${activeClip.id}/download`)}
            download
            aria-label={`${t.download}: ${title}`}
            title={t.download}
            className="group/action flex flex-col items-center gap-1.5 rounded-xl py-1.5 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            <span className="grid size-10 place-items-center rounded-full border border-white/10 bg-white/[0.06] text-white/90 transition-colors group-hover/action:bg-white/[0.14]">
              <ArrowDownToLine className="size-4" />
            </span>
            <span className="line-clamp-1 w-full text-[11px] font-medium text-white/65 transition-colors group-hover/action:text-white">{t.download}</span>
          </a>

          <button
            type="button"
            onClick={copyCaption}
            aria-label={t.tiktokCopyCaption}
            title={t.tiktokCopyCaption}
            className="group/action flex flex-col items-center gap-1.5 rounded-xl py-1.5 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            <span className="grid size-10 place-items-center rounded-full border border-white/10 bg-white/[0.06] text-white/90 transition-colors group-hover/action:bg-white/[0.14]">
              {copied ? <Check className="size-4 text-accent" /> : <Copy className="size-4" />}
            </span>
            <span className="line-clamp-1 w-full text-[11px] font-medium text-white/65 transition-colors group-hover/action:text-white">{t.tiktokCopyCaption}</span>
          </button>

          <Link
            to="/clips/$clipId/edit"
            params={{ clipId: activeClip.id }}
            onClick={() => onOpenChange(false)}
            aria-label={`Edit clip: ${title}`}
            title="Edit clip"
            className="group/action flex flex-col items-center gap-1.5 rounded-xl py-1.5 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            <span className="grid size-10 place-items-center rounded-full border border-white/10 bg-white/[0.06] text-white/90 transition-colors group-hover/action:bg-white/[0.14]">
              <Pencil className="size-4" />
            </span>
            <span className="line-clamp-1 w-full text-[11px] font-medium text-white/65 transition-colors group-hover/action:text-white">Edit clip</span>
          </Link>

          <Link
            to="/jobs/$jobId"
            params={{ jobId: activeClip.job.id }}
            onClick={() => onOpenChange(false)}
            aria-label={`${t.openJob}: ${title}`}
            title={t.openJob}
            className="group/action flex flex-col items-center gap-1.5 rounded-xl py-1.5 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            <span className="grid size-10 place-items-center rounded-full border border-white/10 bg-white/[0.06] text-white/90 transition-colors group-hover/action:bg-white/[0.14]">
              <ExternalLink className="size-4" />
            </span>
            <span className="line-clamp-1 w-full text-[11px] font-medium text-white/65 transition-colors group-hover/action:text-white">{t.openJob}</span>
          </Link>

          <button
            type="button"
            onClick={openDelete}
            disabled={remove.isPending}
            aria-label={`${t.deleteClip}: ${title}`}
            title={t.deleteClip}
            className="group/action flex flex-col items-center gap-1.5 rounded-xl py-1.5 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/70 disabled:opacity-50"
          >
            <span className="grid size-10 place-items-center rounded-full border border-white/10 bg-white/[0.06] text-white/90 transition-colors group-hover/action:border-destructive group-hover/action:bg-destructive group-hover/action:text-destructive-foreground">
              {remove.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
            </span>
            <span className="line-clamp-1 w-full text-[11px] font-medium text-white/65 transition-colors group-hover/action:text-white">{t.deleteClip}</span>
          </button>
        </div>

        {/* Performance & publication stats */}
        {viewsSummary.hasPublished && (
          <div className="space-y-3 border-t border-white/10 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-[11px] font-medium uppercase tracking-[0.06em] text-white/45">{t.viewStats}</p>
                {viewsSummary.totalViews !== null && (
                  <p className="mt-1 flex items-center gap-1.5 font-mono text-sm font-semibold tabular-nums text-white">
                    <Eye aria-hidden="true" className="size-4 text-white/55" />
                    {formatExactCount(viewsSummary.totalViews, language)}
                    <span className="font-sans text-xs font-normal text-white/50">{t.views}</span>
                  </p>
                )}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={refreshMetrics.isPending || !remoteClipId}
                onClick={() => { if (remoteClipId) refreshMetrics.mutate(remoteClipId) }}
                className="h-8 gap-1.5 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 text-xs text-white/85 hover:bg-white/[0.12] hover:text-white"
              >
                <RefreshCw aria-hidden="true" className={cn("size-3.5", refreshMetrics.isPending && "animate-spin")} />
                {refreshMetrics.isPending ? t.refreshingStats : t.refreshStats}
              </Button>
            </div>

            <div className="divide-y divide-white/[0.08] rounded-xl border border-white/[0.08] bg-white/[0.03] px-3.5">
              {viewsSummary.byPlatform.map((entry) => (
                <div key={entry.platform} className="space-y-1 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="flex items-center gap-2 font-medium text-white/90">
                      <PlatformMark platform={entry.platform} className="size-4 shrink-0 [&_.fill-foreground]:fill-white" />
                      {t.socialPlatforms[entry.platform]}
                    </span>
                    {entry.viewCount !== null ? (
                      <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums text-white/60">
                        <span className="inline-flex items-center gap-1 text-white">
                          <Eye aria-hidden="true" className="size-3.5 text-white/50" />
                          {formatExactCount(entry.viewCount, language)}
                        </span>
                        {entry.likeCount !== null && (
                          <span className="inline-flex items-center gap-1">
                            <Heart aria-hidden="true" className="size-3.5" />
                            {formatExactCount(entry.likeCount, language)}
                          </span>
                        )}
                        {entry.commentCount !== null && (
                          <span className="inline-flex items-center gap-1">
                            <MessageCircle aria-hidden="true" className="size-3.5" />
                            {formatExactCount(entry.commentCount, language)}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="text-white/45">{t.statsPending}</span>
                    )}
                  </div>
                  {entry.metricsError && (
                    <p className="text-xs leading-5 text-white/50">
                      {metricsErrorMessage(entry.metricsError, t)}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </>
  )

  return <>
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="inset-0 left-0 top-0 h-dvh w-screen max-h-none max-w-none translate-x-0 translate-y-0 overflow-hidden rounded-none border-0 bg-black p-0 text-white shadow-2xl outline-none md:inset-auto md:left-1/2 md:top-1/2 md:h-auto md:max-h-[calc(100dvh-1.5rem)] md:w-auto md:max-w-[calc(100vw-1.5rem)] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-2xl md:border md:border-white/12 md:p-0" onKeyDown={handleKeyDown}>
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">{metaLabel}{showTimeRange ? ` · ${timeRange}` : ""}</DialogDescription>
        <PreviewFrame stage={stage} sidebar={desktopSidebar} aspectRatio={activeClip.job.aspectRatio} />
      </DialogContent>
    </Dialog>

    {/* Player Clip Details & Stats Drawer (mobile) */}
    <Drawer open={detailsOpen} onOpenChange={setDetailsOpen}>
      <DrawerContent className="flex max-h-[85dvh] flex-col overflow-hidden pb-0">
        <DrawerHeader className="shrink-0 border-b border-border px-4 py-3.5 text-left">
          <DrawerTitle className="font-display text-base font-semibold leading-snug">{title}</DrawerTitle>
          <DrawerDescription asChild>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {metaLabel && <span className="min-w-0 truncate">{metaLabel}</span>}
              {showTimeRange && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">{timeRange}</span>
                </>
              )}
              {typeof activeClip.viralScore === "number" && <ViralScorePill score={activeClip.viralScore} surface="card" />}
              {resolveClipWorkspaceId(activeClip) && <WorkspaceBadge workspaceId={resolveClipWorkspaceId(activeClip)} />}
              {activeClip.job.aspectRatio !== "9:16" && (
                <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                  {activeClip.job.aspectRatio}
                </Badge>
              )}
            </div>
          </DrawerDescription>
        </DrawerHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {showHookText && (
            <div className="rounded-lg border border-border bg-muted/35 px-3 py-2.5 text-xs">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t.hookLabel}</span>
              <p className="mt-1 italic leading-5 text-foreground">“{hookText}”</p>
            </div>
          )}

          {/* Full caption + hashtags + copy */}
          <div className="space-y-2.5 rounded-xl border border-border bg-muted/20 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">{tiktokCopy ? t.captionTikTok : t.publishCaptionLabelTikTok}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={copyCaption}
                className="min-h-11 cursor-pointer gap-1.5 px-3 text-xs"
              >
                {copied ? <Check aria-hidden="true" className="size-3.5 text-accent"/> : <Copy aria-hidden="true" className="size-3.5"/>}
                {t.tiktokCopyCaption}
              </Button>
            </div>
            {hasCaption ? (
              <div className="space-y-2 text-sm leading-6 text-foreground">
                {captionText && <p className="whitespace-pre-line">{captionText}</p>}
                {tags.length > 0 && (
                  <p className="flex flex-wrap gap-x-2 gap-y-1 text-xs">
                    {tags.map((tag) => (
                      <span key={tag} className="font-semibold text-primary">#{tag}</span>
                    ))}
                  </p>
                )}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t.noCaptionYet}</p>
            )}
            {clipCaptionControls}
          </div>

          {/* Per-platform performance stats + refresh */}
          {viewsSummary.hasPublished && (
            <div className="space-y-3 rounded-xl border border-border bg-muted/20 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="text-xs font-medium uppercase tracking-[.06em] text-muted-foreground">{t.viewStats}</span>
                  {viewsSummary.totalViews !== null && (
                    <p className="mt-0.5 flex items-center gap-1.5 font-mono text-sm font-semibold tabular-nums text-foreground">
                      <Eye aria-hidden="true" className="size-4 text-muted-foreground"/>
                      {formatExactCount(viewsSummary.totalViews, language)}
                      <span className="font-sans text-xs font-normal text-muted-foreground">{t.views}</span>
                    </p>
                  )}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={refreshMetrics.isPending || !remoteClipId}
                  onClick={() => { if (remoteClipId) refreshMetrics.mutate(remoteClipId) }}
                  className="min-h-10 gap-1.5 px-3 text-xs"
                >
                  <RefreshCw aria-hidden="true" className={cn("size-3.5", refreshMetrics.isPending && "animate-spin")}/>
                  {refreshMetrics.isPending ? t.refreshingStats : t.refreshStats}
                </Button>
              </div>
              <div className="divide-y divide-border/70">
                {viewsSummary.byPlatform.map((entry) => (
                  <div key={entry.platform} className="space-y-1 py-2.5 first:pt-1 last:pb-0">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="flex items-center gap-2 font-medium text-foreground">
                        <PlatformMark platform={entry.platform} className="size-4 shrink-0"/>
                        {t.socialPlatforms[entry.platform]}
                      </span>
                      {entry.viewCount !== null ? (
                        <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums text-muted-foreground">
                          <span className="inline-flex items-center gap-1 text-foreground">
                            <Eye aria-hidden="true" className="size-3.5 text-muted-foreground"/>
                            {formatExactCount(entry.viewCount, language)}
                          </span>
                          {entry.likeCount !== null && (
                            <span className="inline-flex items-center gap-1">
                              <Heart aria-hidden="true" className="size-3.5"/>
                              {formatExactCount(entry.likeCount, language)}
                            </span>
                          )}
                          {entry.commentCount !== null && (
                            <span className="inline-flex items-center gap-1">
                              <MessageCircle aria-hidden="true" className="size-3.5"/>
                              {formatExactCount(entry.commentCount, language)}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-muted-foreground">{t.statsPending}</span>
                      )}
                    </div>
                    {entry.metricsError && (
                      <p className="text-xs leading-5 text-muted-foreground">
                        {metricsErrorMessage(entry.metricsError, t)}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <MoveClipWorkspaceMenu
            clipId={activeClip.id}
            workspaceId={resolveClipWorkspaceId(activeClip)}
            variant="row"
          />

          <Button asChild variant="outline" className="min-h-11 w-full justify-center gap-2 text-sm">
            <Link
              to="/jobs/$jobId"
              params={{ jobId: activeClip.job.id }}
              onClick={() => {
                setDetailsOpen(false)
                onOpenChange(false)
              }}
            >
              <ExternalLink aria-hidden="true" className="size-4"/>
              {t.openJob}
            </Link>
          </Button>
        </div>
      </DrawerContent>
    </Drawer>

    {publishEnabled && publishClip && <PublishDialog clip={publishClip} open onOpenChange={(value) => { if (!value) setPublishClipId(null) }}/>}

    <AlertDialog open={deleteOpen} onOpenChange={(value) => { if (!remove.isPending) setDeleteOpen(value) }}>
      <AlertDialogContent>
        <AlertDialogHeader><AlertDialogTitle>{t.deleteClipTitle}</AlertDialogTitle><AlertDialogDescription>{t.deleteClipDescription}</AlertDialogDescription></AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>{t.cancel}</AlertDialogCancel>
          <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" disabled={remove.isPending} onClick={(event) => { event.preventDefault(); remove.mutate(activeClip.id) }}>{remove.isPending && <LoaderCircle aria-hidden="true" className="mr-2 size-4 animate-spin"/>}{t.confirmDelete}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}

function ViralScorePill({ score, className, surface = "overlay" }: { score: number; className?: string; surface?: "overlay" | "card" }) {
  const t = useT()
  if (!Number.isFinite(score)) return null
  const rounded = Math.max(0, Math.min(100, Math.round(score)))
  const tone = surface === "card"
    ? rounded >= 80
      ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
      : rounded >= 60
        ? "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300"
        : "border-zinc-500/30 bg-zinc-500/12 text-zinc-700 dark:text-zinc-300"
    : rounded >= 80
      ? "border-emerald-400/30 bg-emerald-500/20 text-emerald-300"
      : rounded >= 60
        ? "border-amber-400/30 bg-amber-500/20 text-amber-300"
        : "border-zinc-400/30 bg-zinc-500/25 text-zinc-200"
  const tooltip = t.viralScoreTooltip.replace("{score}", String(rounded))
  return (
    <span
      title={tooltip}
      aria-label={tooltip}
      className={cn(
        "pointer-events-auto inline-flex h-[22px] items-center gap-0.5 rounded-full border px-1.5 font-mono text-[10px] font-semibold tabular-nums",
        surface === "overlay" && "shadow-sm backdrop-blur-md [text-shadow:0_1px_2px_rgb(0_0_0/60%)]",
        tone,
        className,
      )}
    >
      <Flame aria-hidden="true" className="size-3 shrink-0" />
      <span>{rounded}</span>
    </span>
  )
}

function PlatformMark({ platform, className }: { platform: SocialPlatform; className?: string }) {
  if (platform === "tiktok") return <TikTokMark className={className}/>
  if (platform === "instagram") return <InstagramMark className={className}/>
  return <YouTubeMark className={className}/>
}

function PublishBadge({ publications, onPlay, interactive = true }: { publications?: ClipPublication[]; onPlay?: () => void; interactive?: boolean }) {
  const t = useT()
  const locale = useLanguage().language === "id" ? "id-ID" : "en-US"
  if (!publications?.length) return null
  const busy = publications.some((item) => isUploadingPublication(item.status))
  const published = publications.some((item) => item.status === "published")
  const scheduledItems = publications.filter((item) => item.status === "scheduled")
  const hasScheduled = scheduledItems.length > 0
  if (!busy && !published && !hasScheduled) return null

  const liveShown = publications.filter((item) => item.status === "published" || isUploadingPublication(item.status))
  const livePlatforms = (["youtube", "tiktok", "instagram"] as const).filter((platform) => liveShown.some((item) => item.platform === platform))
  const liveSingle = livePlatforms.length === 1 ? t.socialPlatforms[livePlatforms[0]] : null
  const liveLabel = liveSingle ? (busy ? t.publishingTo : t.publishedOn).replace("{platform}", liveSingle) : busy ? t.publishingBadge : t.publishedBadge

  const scheduledPlatforms = (["youtube", "tiktok", "instagram"] as const).filter((platform) => scheduledItems.some((item) => item.platform === platform))
  const scheduledSingle = scheduledPlatforms.length === 1 ? t.socialPlatforms[scheduledPlatforms[0]] : null
  const earliestScheduledAt = scheduledItems
    .map((item) => item.scheduledAt)
    .filter((value): value is string => Boolean(value))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0]
  const formattedTime = earliestScheduledAt ? formatScheduledDateTime(earliestScheduledAt, locale) : ""
  const scheduledTitle = scheduledSingle ? t.scheduledFor.replace("{platform}", scheduledSingle) : t.scheduledBadge
  const scheduledTooltip = formattedTime ? `${scheduledTitle} · ${formattedTime}` : scheduledTitle
  const LiveTrigger = interactive && onPlay ? "button" : "span"

  return (
    <span className={cn("inline-flex flex-wrap items-center gap-1", onPlay && "sm:mt-2")}>
      {(busy || published) && (
        interactive ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <LiveTrigger
                type={onPlay ? "button" : undefined}
                tabIndex={onPlay ? undefined : 0}
                onClick={onPlay}
                aria-label={onPlay ? `${t.playClip} · ${liveLabel}` : liveLabel}
                className={cn(
                  "pointer-events-auto inline-flex h-[22px] items-center gap-1 rounded-full border border-white/15 bg-black/85 pl-1 pr-1.5 text-white shadow-sm backdrop-blur-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-1 focus-visible:ring-offset-black [&_svg]:pointer-events-none",
                  onPlay && "cursor-pointer hover:bg-black/90 active:bg-black/95",
                )}
              >
                {livePlatforms.includes("youtube") && <YouTubeMark className="size-3.5" />}
                {livePlatforms.includes("tiktok") && <TikTokMark className="size-3.5 [&_.fill-foreground]:fill-white" />}
                {livePlatforms.includes("instagram") && <InstagramMark className="size-3.5" />}
                {busy ? <LoaderCircle aria-hidden="true" className="size-3 text-white/80 motion-safe:animate-spin" /> : <CircleCheck aria-hidden="true" className="size-3" />}
              </LiveTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom" align="start">{liveLabel}</TooltipContent>
          </Tooltip>
        ) : (
          <span
            aria-hidden="true"
            className="inline-flex h-[22px] items-center gap-1 rounded-full border border-white/15 bg-black/85 pl-1 pr-1.5 text-white shadow-sm backdrop-blur-sm [&_svg]:pointer-events-none"
          >
            {livePlatforms.includes("youtube") && <YouTubeMark className="size-3.5" />}
            {livePlatforms.includes("tiktok") && <TikTokMark className="size-3.5 [&_.fill-foreground]:fill-white" />}
            {livePlatforms.includes("instagram") && <InstagramMark className="size-3.5" />}
            {busy ? <LoaderCircle aria-hidden="true" className="size-3 text-white/80 motion-safe:animate-spin" /> : <CircleCheck aria-hidden="true" className="size-3" />}
          </span>
        )
      )}
      {hasScheduled && (
        interactive ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                tabIndex={0}
                aria-label={scheduledTooltip}
                className="pointer-events-auto inline-flex h-[22px] items-center gap-1 rounded-full border border-sky-400/40 bg-sky-950 pl-1 pr-1.5 text-sky-100 shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 [&_svg]:pointer-events-none"
              >
                {scheduledPlatforms.includes("youtube") && <YouTubeMark className="size-3.5" />}
                {scheduledPlatforms.includes("tiktok") && <TikTokMark className="size-3.5 [&_.fill-foreground]:fill-white" />}
                {scheduledPlatforms.includes("instagram") && <InstagramMark className="size-3.5" />}
                <Clock aria-hidden="true" className="size-3 text-sky-300" />
                <span className="sr-only">{scheduledTooltip}</span>
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom" align="start">
              <Clock aria-hidden="true" className="size-3 text-sky-400" />
              <span>{scheduledTooltip}</span>
            </TooltipContent>
          </Tooltip>
        ) : (
          <span
            aria-hidden="true"
            className="inline-flex h-[22px] items-center gap-1 rounded-full border border-sky-400/40 bg-sky-950 pl-1 pr-1.5 text-sky-100 shadow-sm [&_svg]:pointer-events-none"
          >
            {scheduledPlatforms.includes("youtube") && <YouTubeMark className="size-3.5" />}
            {scheduledPlatforms.includes("tiktok") && <TikTokMark className="size-3.5 [&_.fill-foreground]:fill-white" />}
            {scheduledPlatforms.includes("instagram") && <InstagramMark className="size-3.5" />}
            <Clock aria-hidden="true" className="size-3 text-sky-300" />
          </span>
        )
      )}
    </span>
  )
}
