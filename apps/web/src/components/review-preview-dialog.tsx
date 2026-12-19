import { useCallback, useEffect, useRef, useState } from "react"
import { ExternalLink, Image, Pause, Play, RotateCcw, Video, X } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  ResponsiveDialog, ResponsiveDialogContent, ResponsiveDialogDescription, ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Slider } from "@/components/ui/slider"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { isDesktopBuild, openExternalUrl } from "@/lib/desktop"
import { getYouTubeTimestampUrl } from "@/lib/embed"
import { useFramePreview, type FrameParams } from "@/lib/frame-preview"
import { useT } from "@/lib/i18n"
import { advancePlayback, initialPlayback, type PlaybackAction } from "@/lib/review-playback"
import type { MediaCutSegment } from "@/lib/split-screen"
import { formatTimeInput } from "@/lib/time-input"
import { connectReviewPlayer } from "./review-youtube-player"

const touchTarget = "cursor-pointer max-md:size-11 pointer-coarse:size-11 focus-visible:ring-foreground motion-reduce:transition-none"
const time = (seconds: number) => formatTimeInput(seconds, { preserveDecimals: true })

export function ReviewPreviewButton({ name, issue, onOpen, hasSourceVideo = true }: {
  name: string
  issue?: string
  onOpen: (trigger: HTMLButtonElement) => void
  hasSourceVideo?: boolean
}) {
  const t = useT()
  const action = hasSourceVideo ? t.reviewPreviewAction : t.framePreview
  const label = hasSourceVideo ? t.reviewPreviewActionNamed.replace("{moment}", name) : `${action} (${name})`
  const Icon = hasSourceVideo ? Play : Image
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={issue ? `${label}. ${issue}` : label}
          aria-disabled={!!issue}
          aria-haspopup="dialog"
          className={`${touchTarget} size-7 self-center aria-disabled:cursor-not-allowed aria-disabled:opacity-60`}
          onClick={event => { if (!issue) onOpen(event.currentTarget) }}
        >
          <Icon aria-hidden="true" className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{issue || action}</TooltipContent>
    </Tooltip>
  )
}

function Control({ label, icon: Icon, onClick, disabled }: {
  label: string
  icon: typeof Play
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" size="icon" variant="ghost" className={touchTarget}
          aria-label={label} onClick={onClick} disabled={disabled}>
          <Icon aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

type Moment = { videoId: string | null; name: string; segments: MediaCutSegment[]; frame?: FrameParams | null }

export function ReviewPreviewDialog({ moment, onClose, restoreFocus }: {
  moment: Moment | null
  onClose: () => void
  restoreFocus: () => void
}) {
  const t = useT()
  const title = useRef<HTMLHeadingElement>(null)
  return (
    <ResponsiveDialog open={!!moment} onOpenChange={open => { if (!open) onClose() }}>
      <ResponsiveDialogContent
        desktopClassName="max-w-[536px] grid-cols-[minmax(0,1fr)]"
        mobileClassName="pb-[max(1rem,env(safe-area-inset-bottom))]"
        onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus() }}
        onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}
        onKeyDownCapture={event => { if (event.key === "Escape") onClose() }}
      >
        <div className="flex items-start justify-between gap-3 max-md:p-4">
          <div className="min-w-0">
            <ResponsiveDialogTitle ref={title} tabIndex={-1} className="outline-none">{t.reviewPreviewTitle}</ResponsiveDialogTitle>
            <ResponsiveDialogDescription className="mt-0.5 line-clamp-2 [overflow-wrap:anywhere]">
              {moment?.name}
            </ResponsiveDialogDescription>
          </div>
          <Control label={t.closePlayer} icon={X} onClick={onClose} />
        </div>
        {moment?.frame ? (
          <MomentFramePreview key={moment.segments[0].startSec} params={moment.frame}
            atSec={moment.segments[0].startSec} videoId={moment.videoId} segments={moment.segments} />
        ) : moment?.videoId ? (
          <Playback key={moment.videoId} videoId={moment.videoId} segments={moment.segments} />
        ) : null}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

function MomentFramePreview({ params, atSec, videoId, segments }: {
  params: FrameParams
  atSec: number
  videoId: string | null
  segments: MediaCutSegment[]
}) {
  const t = useT()
  const [showFrame, setShowFrame] = useState(!videoId)
  const preview = useFramePreview(params, atSec)
  const frame = preview.frame
  const error = preview.errorKind && {
    busy: t.frameBusy, invalid: t.frameInvalid, failed: t.frameFailed,
    network: t.frameNetwork, expired: t.frameExpired,
  }[preview.errorKind]
  const renderFrame = () => {
    setShowFrame(true)
    if (!frame) preview.renderAt(atSec)
  }
  return (
    <div className="min-h-0 min-w-0 overflow-y-auto overscroll-contain max-md:px-4">
      <div className="flex items-center justify-end gap-1 pb-1">
        {showFrame && videoId && <Control label={t.frameViewVideo} icon={Video} onClick={() => setShowFrame(false)} />}
        <Control label={t.framePreview} icon={Image} onClick={renderFrame}
          disabled={showFrame && (preview.running || !!frame)} />
      </div>
      {showFrame ? (
        <div className="mx-auto grid aspect-[9/16] w-full max-w-[min(100%,32svh)] place-items-center overflow-hidden rounded-lg bg-muted text-center text-sm">
          {frame ? (
            <img src={frame.imageUrl} width={frame.width} height={frame.height} className="size-full object-contain"
              alt={t.frameImageAlt.replace("{time}", time(frame.atSec))} onError={() => preview.markImageBroken(frame.id)} />
          ) : error ? (
            <p role="alert" className="p-3">{error}</p>
          ) : preview.running ? (
            <p role="status" className="p-3">{preview.queued ? t.frameQueued : t.frameRendering}</p>
          ) : (
            <p className="p-3">{t.frameTime} {time(atSec)}</p>
          )}
        </div>
      ) : videoId && <Playback videoId={videoId} segments={segments} />}
    </div>
  )
}

function Playback({ videoId, segments }: { videoId: string; segments: MediaCutSegment[] }) {
  const t = useT()
  const host = useRef<HTMLDivElement>(null)
  const player = useRef<ReturnType<typeof connectReviewPlayer> | null>(null)
  const [state, setState] = useState(() => initialPlayback(segments, performance.now()))
  const current = useRef(state)
  const [drag, setDrag] = useState<number | null>(null)
  const dragging = useRef(false)

  const dispatch = useCallback((event: PlaybackAction) => {
    const next = advancePlayback(current.current, event, performance.now())
    if (next.state !== current.current) {
      current.current = next.state
      setState(next.state)
    }
    if (next.command) player.current?.send(next.command)
  }, [])

  useEffect(() => {
    if (!host.current || state.error !== null) return
    const connection = connectReviewPlayer(host.current, videoId, dispatch)
    player.current = connection
    return () => {
      player.current = null
      connection.dispose()
    }
  }, [videoId, dispatch, state.error])

  useEffect(() => { dispatch({ type: "edit", segments }) }, [dispatch, segments])
  useEffect(() => {
    if (!state.deadline) return
    const timer = window.setTimeout(() => dispatch({ type: "timeout", op: state.op }),
      Math.max(0, Math.ceil(state.deadline - performance.now())) + 1)
    return () => clearTimeout(timer)
  }, [dispatch, state.deadline, state.op])

  const active = state.segments[state.index]
  const position = drag ?? state.position
  const clock = `${time(position)} / ${time(state.total)}`
  const ordinal = t.reviewPreviewSegment
    .replace("{current}", String(state.index + 1))
    .replace("{total}", String(state.segments.length))
  const start = Math.floor(active.startSec)
  const url = getYouTubeTimestampUrl(videoId, start)
  const fallback = <><ExternalLink aria-hidden="true" />{t.reviewPreviewOpenAt.replace("{time}", time(start))}</>
  const error = state.error === 100 ? t.reviewPreviewUnavailable
    : state.error === 101 || state.error === 150 ? t.reviewPreviewEmbedBlocked : t.reviewPreviewError

  return (
    <div className="min-h-0 min-w-0 overflow-y-auto overscroll-contain max-md:px-4">
      {state.error !== null ? (
        <div className="flex aspect-video min-h-[200px] w-full flex-col items-center justify-center gap-3 rounded-lg bg-muted p-4 text-center text-sm [overflow-wrap:anywhere]">
          <p role="alert" data-error-code={state.error}>{error}</p>
          {isDesktopBuild() ? (
            <Button type="button" variant="outline" className="h-auto min-h-11 max-w-full cursor-pointer whitespace-normal"
              onClick={() => void openExternalUrl(url).catch(() => toast.error(t.reviewPreviewError))}>
              {fallback}
            </Button>
          ) : (
            <Button variant="outline" asChild className="h-auto min-h-11 max-w-full whitespace-normal">
              <a href={url} target="_blank" rel="noopener noreferrer">{fallback}</a>
            </Button>
          )}
        </div>
      ) : (
        <>
          <div className="relative aspect-video min-h-[200px] w-full overflow-hidden rounded-lg bg-black">
            {!state.ready && <p role="status" className="absolute inset-0 grid place-items-center text-sm text-white">{t.loading}</p>}
            <div ref={host} className="absolute inset-0" />
          </div>
          <div className="px-1 pt-1" data-vaul-no-drag="">
            <Slider
              className="h-11 cursor-pointer [&_[data-slot=slider-track]]:bg-muted-foreground/70 [&_[data-slot=slider-thumb]]:ring-foreground"
              aria-label={t.reviewPreviewPosition}
              aria-valuetext={clock}
              disabled={!state.ready}
              max={Math.round(state.total * 30)}
              value={[Math.round(position * 30)]}
              onPointerDown={() => { dragging.current = true }}
              onPointerUp={() => { dragging.current = false; setDrag(null) }}
              onPointerCancel={() => { dragging.current = false; setDrag(null) }}
              onValueChange={([frame]) => { if (dragging.current) setDrag(frame / 30) }}
              onValueCommit={([frame]) => dispatch({ type: "scrub", position: frame / 30 })}
            />
          </div>
          <div className="flex flex-wrap items-center gap-x-1 gap-y-2 px-1 pb-1">
            <Control label={state.playing ? t.reviewPreviewPause : t.reviewPreviewPlay}
              icon={state.playing ? Pause : Play} disabled={!state.ready || state.ended}
              onClick={() => dispatch({ type: "toggle" })} />
            <Control label={t.reviewPreviewReplay} icon={RotateCcw} disabled={!state.ready}
              onClick={() => dispatch({ type: "replay" })} />
            <div className="ml-auto min-w-0 text-right font-mono text-xs tabular-nums [overflow-wrap:anywhere]">
              <p>{clock}</p>
              <p aria-live="polite" className="mt-1 text-muted-foreground">
                {state.segments.length > 1 && <span className="font-sans">{ordinal} · </span>}
                <span className="inline-block">{time(active.startSec)}–{time(active.endSec)}</span>
              </p>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
