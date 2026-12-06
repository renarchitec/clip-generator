import { DemoResultInvite } from "@/components/feedback"
import { useWorkspaceUser } from "@/lib/demo-context"
import { Check, LoaderCircle } from "lucide-react"
import type { JobSnapshot } from "@/lib/api"
import type { ActiveEditorRender } from "@/lib/clip-editor"
import type { useT } from "@/lib/i18n"
import { ClipCard, ClipCardGrid, clipAspectClass, type ClipCardData } from "@/components/clip-card"
import { ClipCardCarousel } from "@/components/clip-card-carousel"

export function clipCardFromJob(job: JobSnapshot, clip: JobSnapshot["clips"][number]): ClipCardData {
  return {
    ...clip,
    hookBanner: clip.hookBanner ?? job.hookBanner,
    hookMotion: clip.hookMotion ?? job.hookMotion,
    hookDisplayMode: clip.hookDisplayMode ?? job.hookDisplayMode,
    hookOverlayDuration: clip.hookOverlayDuration ?? job.hookOverlayDuration,
    job: {
      id: job.id,
      url: job.url,
      aspectRatio: job.aspectRatio,
      workspaceId: job.workspaceId ?? null,
    },
  }
}

const stages = ["download", "transcribe", "select", "render", "save"] as const
type Copy = ReturnType<typeof useT>

function timecode(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds))
  return `${String(Math.floor(safe / 60)).padStart(2, "0")}:${String(safe % 60).padStart(2, "0")}`
}

function editorStageLabel(t: Copy, stage: string | undefined) {
  if (!stage) return ""
  const map = t.stages as Record<string, string>
  return map[stage] ?? stage
}

export function EditorRenderPlaceholderCard({
  render,
  aspectRatio = "9:16",
  index = 0,
  t,
}: {
  render: ActiveEditorRender
  aspectRatio?: JobSnapshot["aspectRatio"]
  index?: number
  t: Copy
}) {
  const progress = render.progress
  const percent = typeof progress?.percent === "number" && Number.isFinite(progress.percent)
    ? Math.max(0, Math.min(100, Math.round(progress.percent)))
    : null
  const stage = progress?.stage ?? "render"
  const stageText = progress?.message || editorStageLabel(t, stage)
  const title = render.title?.trim() || t.clip
  const detail = [
    stageText,
    percent !== null ? `${percent}%` : null,
    progress?.elapsedSec !== undefined ? timecode(progress.elapsedSec) : null,
  ].filter(Boolean).join(" · ")
  const blur = `${stage === "render" && percent !== null ? Math.max(0.5, 7 - percent * 0.045) : stage === "save" ? 1 : 6}px`
  const opacity = stage === "render" && percent !== null ? String(Math.min(0.95, 0.68 + percent * 0.0025)) : ".78"

  return (
    <article
      role="status"
      aria-live="polite"
      aria-label={`${t.renderingNewCopy}: ${title}${detail ? `, ${detail}` : ""}`}
      data-testid={`editor-render-placeholder-${render.renderId}`}
      className={`job-assembly__placeholder ${clipAspectClass(aspectRatio)} relative min-w-0 overflow-hidden rounded-lg border border-border bg-card`}
    >
      <div
        className="job-assembly__frame absolute inset-0"
        style={{ "--card-index": index, "--frame-blur": blur, "--frame-opacity": opacity } as React.CSSProperties}
        aria-hidden="true"
      >
        <div className="job-assembly__art absolute inset-0" />
        <div className="job-assembly__scan absolute inset-y-0 -left-1/2 w-1/2" />
        <div className="absolute inset-x-3 bottom-16 space-y-2">
          <span className="job-assembly__bar block h-1 w-1/3 rounded-full" />
          <span className="job-assembly__bar block h-1.5 w-4/5 rounded-full" />
          <span className="flex gap-1 pt-1">
            {Array.from({ length: 9 }, (_, bar) => (
              <i
                key={bar}
                className="job-assembly__wave h-3 flex-1 rounded-sm bg-primary/35"
                style={{ "--bar-index": bar } as React.CSSProperties}
              />
            ))}
          </span>
        </div>
      </div>

      <div className="pointer-events-none absolute left-2 right-2 top-2 z-[2] flex items-center gap-1.5">
        <span className="inline-flex min-h-[22px] max-w-full items-center gap-1.5 rounded-full border border-white/20 bg-black/80 px-2 py-0.5 text-[10px] font-semibold leading-none text-white shadow-sm backdrop-blur-sm">
          <LoaderCircle aria-hidden="true" className="size-3 shrink-0 animate-spin text-[#5CE1C4] motion-reduce:animate-none" />
          <span className="truncate font-mono tabular-nums">{detail || t.renderingNewCopy}</span>
        </span>
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-[2] bg-gradient-to-t from-black/95 via-black/80 to-transparent px-3 pb-3 pt-14 text-left text-white">
        <p className="line-clamp-2 text-xs font-semibold leading-5 sm:text-sm">{title}</p>
        <p className="mt-0.5 text-[10px] leading-4 text-white/85 sm:text-xs">{t.renderingNewCopy}</p>
      </div>

      {percent !== null && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 z-[3] h-1 bg-white/15"
        >
          <div
            className="h-full bg-[#5CE1C4] transition-[width] duration-300 motion-reduce:transition-none"
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
    </article>
  )
}

export function JobAssembly({ job, t, layout = "grid" }: { job: JobSnapshot; t: Copy; /** "carousel" = single swipeable row (workspace Results); "grid" = wrapping grid (job details) */ layout?: "grid" | "carousel" }) {
  const { user, isDemo } = useWorkspaceUser()
  const Cards = layout === "carousel" ? ClipCardCarousel : ClipCardGrid
  const running = job.status === "queued" || job.status === "running"
  const done = job.status === "done"
  const stage = job.stage ?? "download"
  const stageIndex = stages.indexOf(stage)
  const stepLabel = t.stageStep.replace("{current}", String(stageIndex + 1)).replace("{total}", String(stages.length))
  const progress = Math.max(0, Math.min(100, job.progress ?? 0))
  const clips = job.clips.filter((clip) => !clip.deletedAt)
  const expected = job.mode === "manual" && job.ranges?.length ? job.ranges.length : (job.clipCount ?? 3)
  const remaining = typeof job.pendingClipsCount === "number"
    ? Math.max(0, job.pendingClipsCount)
    : Math.max(0, expected - clips.length)

  return <div className="space-y-5">
    {isDemo && user && done && clips.length > 0 && <DemoResultInvite key={user.id} userId={user.id} jobId={job.id} />}
    {running && <div className="rounded-lg border border-border bg-secondary/20 p-4">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div><p className={job.status === "queued" ? "font-medium" : "hidden font-medium sm:block"}>{job.status === "queued" ? t.status.queued : t.stages[stage]}</p><p className="mt-1 text-xs text-muted-foreground">{job.message || t.assemblingClips}</p></div>
        <span className="font-mono text-sm tabular-nums text-muted-foreground">{progress}%</span>
      </div>
      <div role="progressbar" aria-label={t.processing} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress} className="mb-4 h-1.5 overflow-hidden rounded-full bg-secondary"><div className="h-full bg-primary transition-[width] duration-500" style={{ width: `${progress}%` }}/></div>
      <div className="mb-4 sm:hidden">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs">
          <span className="font-medium text-foreground">{t.stages[stage]}</span>
          <span className="text-muted-foreground tabular-nums">{stepLabel}</span>
        </div>
        <div aria-hidden="true" className="grid grid-cols-5 gap-1.5">
          {stages.map((item, index) => (
            <span key={item} className={`h-1.5 rounded-full ${index < stageIndex ? "bg-primary/55" : index === stageIndex ? "bg-primary" : "bg-border"}`} />
          ))}
        </div>
      </div>
      <ol aria-label={t.processing} className="mb-4 hidden grid-cols-5 gap-1 sm:grid">{stages.map((item, index) => <li key={item} aria-current={index === stageIndex ? "step" : undefined} className={`min-w-0 border-t-2 pt-2 text-[10px] leading-4 ${index < stageIndex ? "border-primary/60 text-muted-foreground" : index === stageIndex ? "border-primary text-foreground" : "border-border text-muted-foreground/65"}`}><span className="flex items-start gap-1">{index < stageIndex ? <Check className="mt-0.5 size-3 shrink-0"/> : index === stageIndex ? <LoaderCircle className="mt-0.5 size-3 shrink-0 animate-spin motion-reduce:animate-none"/> : <span className="mt-0.5 size-3 shrink-0 rounded-full border border-current"/>}<span>{t.stages[item]}</span></span></li>)}</ol>
      <Cards aspectRatio={job.aspectRatio} aria-label={t.assemblingClips} className={`job-assembly ${`job-stage-${stage}`}`}>
        {clips.map((clip, index) => <ClipCard key={clip.id} clip={clipCardFromJob(job, clip)} index={index} meta={`${timecode(clip.startSec)}–${timecode(clip.endSec)}`}/>) }
        {Array.from({ length: remaining }, (_, index) => <article key={`placeholder-${index}`} aria-label={`${t.clip} ${clips.length + index + 1} ${t.assemblingClips}`} className={`job-assembly__placeholder ${clipAspectClass(job.aspectRatio)} relative min-w-0 overflow-hidden rounded-lg border border-border bg-card`}>
          <div className="job-assembly__frame absolute inset-0" style={{ "--card-index": clips.length + index, "--frame-blur": `${stage === "render" ? Math.max(0.5, 7 - progress * 0.045) : stage === "save" ? 1 : 7}px`, "--frame-opacity": stage === "render" ? String(Math.min(0.95, 0.68 + progress * 0.0025)) : stage === "select" ? ".84" : stage === "save" ? ".96" : ".72" } as React.CSSProperties} aria-hidden="true"><div className="job-assembly__art absolute inset-0"/><div className="job-assembly__scan absolute inset-y-0 -left-1/2 w-1/2"/><div className="absolute inset-x-3 bottom-4 space-y-2"><span className="job-assembly__bar block h-1 w-1/3 rounded-full"/><span className="job-assembly__bar block h-1.5 w-4/5 rounded-full"/><span className="job-assembly__bar block h-1.5 w-3/5 rounded-full"/><span className="flex gap-1 pt-1">{Array.from({ length: 9 }, (_, bar) => <i key={bar} className="job-assembly__wave h-3 flex-1 rounded-sm bg-primary/35" style={{ "--bar-index": bar } as React.CSSProperties}/>)}</span></div><span className="job-assembly__timecode absolute left-2 top-2 rounded px-1.5 py-1 font-mono text-[9px] tabular-nums">{timecode((clips.length + index) * 24)} · {String(clips.length + index + 1).padStart(2, "0")}</span></div>
        </article>)}
      </Cards>
    </div>}
    {done && clips.length > 0 && <Cards aspectRatio={job.aspectRatio} aria-label={t.readyClips}>
      {clips.map((clip, index) => <ClipCard key={clip.id} clip={clipCardFromJob(job, clip)} index={index} meta={`${timecode(clip.startSec)}–${timecode(clip.endSec)}`}/>) }
    </Cards>}
    {done && clips.length === 0 && <p className="text-sm text-muted-foreground">{t.generatedAppear}</p>}
  </div>
}
