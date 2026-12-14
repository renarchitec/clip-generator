import { createFileRoute, Link, redirect } from "@tanstack/react-router"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowUpRight, Check, CheckCircle2, CirclePlay, Film, LayoutGrid, Link2, List, ListChecks, LoaderCircle, MoreVertical, Pencil, RefreshCw, Square, SquareCheck, Trash2, Upload, X } from "lucide-react"
import { useEffect, useId, useRef, useState, type ComponentProps } from "react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { WorkspaceShell } from "@/components/chrome"
import { MoveJobWorkspaceMenu, WorkspaceBadge } from "@/components/workspace-switcher"
import { useClipPoster } from "@/hooks/use-clip-poster"
import { api, bulkDeleteJobs, JOB_BULK_MAX, workspacesKey, type Job, type JobSnapshot, type User } from "@/lib/api"
import { getCurrentUser } from "@/lib/auth"
import { useWorkspaceUser } from "@/lib/demo-context"
import { getYouTubeThumbnail } from "@/lib/embed"
import { relativeAge, sourceLabel } from "@/lib/format"
import { useLanguage, useT } from "@/lib/i18n"
import { useSidebarState } from "@/lib/sidebar"
import { cn } from "@/lib/utils"
import { useWorkspaces, WORKSPACE_UNCATEGORIZED, workspaceColorDotClass } from "@/lib/workspaces"

export const Route = createFileRoute("/jobs/")({
  beforeLoad: async ({ location }) => {
    const user = await getCurrentUser()
    if (!user) throw redirect({ to: "/login", search: { redirect: location.href } })
    return { user }
  },
  component: JobsIndex,
})

const JOBS_VIEW_KEY = "clipper_jobs_view"
type JobsView = "list" | "card"
type DeleteTarget = string | string[]

function canDeleteJob(job: Job) {
  return job.status === "done" || job.status === "failed" || job.status === "cancelled"
}

function jobSource(job: Job, copy: ReturnType<typeof useT>["jobList"]) {
  const syntheticTitle = job.url === "Merged clips" ? copy.mergedSource : job.url === "Desktop upload" ? copy.desktopSource : null
  const title = job.primarySource?.label || syntheticTitle || sourceLabel(job.url)
  return { title, showUrl: !syntheticTitle && title !== job.url }
}

function JobsIndex() {
  const { user } = Route.useRouteContext() as { user: User }
  return <WorkspaceShell user={user}><JobsCollection /></WorkspaceShell>
}

function JobsCollection() {
  const t = useT()
  const copy = t.jobList
  const client = useQueryClient()
  const { isDemo, refreshQuota } = useWorkspaceUser()
  const { minimized } = useSidebarState()
  const { hydrated, effectiveWorkspaceId, activeWorkspace, setActiveWorkspaceId } = useWorkspaces()
  const [view, setView] = useState<JobsView>("list")
  const [selectionWorkspace, setSelectionWorkspace] = useState(effectiveWorkspaceId)
  const [selecting, setSelecting] = useState(false)
  const [selection, setSelection] = useState<Set<string>>(() => new Set())
  const [confirmation, setConfirmation] = useState<DeleteTarget | null>(null)
  const listViewTrigger = useRef<HTMLButtonElement>(null)
  const selectTrigger = useRef<HTMLButtonElement>(null)
  const deleteTrigger = useRef<HTMLButtonElement>(null)
  const itemTrigger = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(JOBS_VIEW_KEY)
      if (saved === "list" || saved === "card") setView(saved)
    } catch { /* Storage can be disabled. */ }
  }, [])

  function changeView(next: JobsView) {
    setView(next)
    try {
      window.localStorage.setItem(JOBS_VIEW_KEY, next)
    } catch { /* Storage can be disabled. */ }
  }

  if (selectionWorkspace !== effectiveWorkspaceId) {
    setSelectionWorkspace(effectiveWorkspaceId)
    setSelecting(false)
    setSelection(new Set())
    setConfirmation(null)
  }

  const jobs = useQuery({
    queryKey: ["jobs", "list", effectiveWorkspaceId],
    queryFn: () => {
      const qs = effectiveWorkspaceId !== "all" ? `?workspaceId=${encodeURIComponent(effectiveWorkspaceId)}` : ""
      return api<Job[]>(`/jobs${qs}`)
    },
    enabled: hydrated,
    refetchInterval: 5000,
  })
  const eligible = jobs.data?.filter(canDeleteJob) ?? []
  const selected = eligible.filter((job) => selection.has(job.id))
  const selectAll = eligible.slice(0, JOB_BULK_MAX)
  const currentJob = typeof confirmation === "string" ? jobs.data?.find((job) => job.id === confirmation) : undefined
  const confirmed = Array.isArray(confirmation) ? selected.filter((job) => confirmation.includes(job.id)) : []
  const confirmedClips = confirmed.reduce((total, job) => total + job.clipsCount, 0)

  useEffect(() => {
    if (!jobs.isSuccess) return
    const allowed = new Set(jobs.data.filter(canDeleteJob).map((job) => job.id))
    setSelection((current) =>
      [...current].every((id) => allowed.has(id)) ? current : new Set([...current].filter((id) => allowed.has(id))),
    )
  }, [jobs.data, jobs.isSuccess])

  function focusFallbackControl() {
    if (selectTrigger.current && !selectTrigger.current.disabled) selectTrigger.current.focus()
    else listViewTrigger.current?.focus()
  }

  function exitSelection() {
    setSelecting(false)
    setSelection(new Set())
    focusFallbackControl()
  }

  const prevJobCount = useRef<number>(0)
  useEffect(() => {
    const count = jobs.data?.length ?? 0
    if (prevJobCount.current > 0 && count === 0) {
      if (selecting) setSelecting(false)
      if (document.activeElement === document.body || document.activeElement === selectTrigger.current) {
        listViewTrigger.current?.focus()
      }
    }
    prevJobCount.current = count
  }, [selecting, jobs.data?.length])

  useEffect(() => {
    if (!selecting || confirmation) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"]')) return
      event.preventDefault()
      exitSelection()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [selecting, confirmation])

  const cancelJob = useMutation({
    mutationFn: (id: string) => api<JobSnapshot>(`/jobs/${id}/cancel`, { method: "POST" }),
    onSuccess: (updated) => {
      client.setQueryData(["jobs", updated.id], updated)
      void client.invalidateQueries({ queryKey: ["jobs", updated.id] })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["clips", "recent"] })
      const savedCount = updated.clips.filter((clip) => !clip.deletedAt).length
      toast.success(updated.status === "done" ? t.jobFinishedEarly.replace("{count}", String(savedCount)) : t.jobCancelled)
    },
    onError: () => toast.error(t.jobStopFailed),
  })

  const deleteJobs = useMutation({
    mutationFn: (target: DeleteTarget) => bulkDeleteJobs(Array.isArray(target) ? target : [target]),
    onSuccess: ({ deletedCount, jobIds }, requested) => {
      if (typeof requested === "string" && !deletedCount) {
        void client.invalidateQueries({ queryKey: ["jobs"] })
        toast.error(copy.deleteItemUnavailable)
        return
      }
      for (const id of jobIds) {
        client.removeQueries({ queryKey: ["jobs", "detail", id], exact: true })
        client.removeQueries({ queryKey: ["jobs", id], exact: true })
      }
      if (typeof requested === "string") {
        itemTrigger.current = null
        const removeJob = (rows?: Job[]) => rows?.filter((job) => job.id !== requested)
        client.setQueryData<Job[]>(["jobs"], removeJob)
        client.setQueriesData<Job[]>({ queryKey: ["jobs", "list"] }, removeJob)
        setSelection((current) => {
          const next = new Set(current)
          next.delete(requested)
          return next
        })
        toast.success(t.jobDeleted)
        return
      }
      const skipped = requested.length - jobIds.length
      const deletedLabel = (deletedCount === 1 ? copy.deletedOne : copy.deletedMany).replace("{count}", String(deletedCount))
      if (skipped > 0) {
        toast.message(`${deletedLabel} ${(skipped === 1 ? copy.skippedOne : copy.skippedMany).replace("{count}", String(skipped))}`)
      } else {
        toast.success(deletedLabel)
      }
      setSelecting(false)
      setSelection(new Set())
    },
    onError: (_, requested) => {
      toast.error(typeof requested === "string" ? t.jobDeleteFailed : copy.deleteError)
    },
    onSettled: (result, _, requested) => {
      setConfirmation(null)
      if (typeof requested === "string" && !result?.deletedCount) return
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["clips"] })
      void client.invalidateQueries({ queryKey: workspacesKey })
      if (isDemo) refreshQuota()
    },
  })
  const deleting = deleteJobs.isPending
  const uncategorized = effectiveWorkspaceId === WORKSPACE_UNCATEGORIZED
  const capHint = copy.capHint.replace("{max}", String(JOB_BULK_MAX))
  const countLabel = selected.length === 1 ? copy.selectedOne : copy.selectedMany.replace("{count}", String(selected.length))

  return <section className={cn("min-w-0", selecting && "pb-[calc(8rem+env(safe-area-inset-bottom))] sm:pb-20")}>
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3 border-b border-border pb-4 sm:mb-6 sm:pb-5">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="font-display text-xl font-medium tracking-[-.025em]">{t.jobs}</h2>
          <WorkspaceBadge workspaceId={activeWorkspace?.id} showUncategorized={uncategorized} />
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{t.jobsDescription}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label={copy.viewLabel} className="flex items-center gap-0.5 rounded-lg border border-border bg-card p-0.5">
          <JobsIconButton ref={listViewTrigger} label={copy.listView} aria-pressed={view === "list"} onClick={() => changeView("list")}><List aria-hidden="true" /></JobsIconButton>
          <JobsIconButton label={copy.cardView} aria-pressed={view === "card"} onClick={() => changeView("card")}><LayoutGrid aria-hidden="true" /></JobsIconButton>
        </div>
        <JobsIconButton ref={selectTrigger} label={copy.selectMode} aria-pressed={selecting} onClick={() => selecting ? exitSelection() : setSelecting(true)}
          disabled={!selecting && !jobs.data?.length} className="border-border bg-card">
          <SquareCheck aria-hidden="true" />
        </JobsIconButton>
      </div>
    </div>

    {jobs.isPending ? (
      <div className="divide-y divide-border border-y border-border" role="status" aria-label={t.loading}>
        {[0, 1, 2, 3].map((item) => <div key={item} className="space-y-3 py-5"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-2 w-full" /></div>)}
      </div>
    ) : jobs.isError && !jobs.data ? (
      <Alert variant="destructive">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-3"><span>{t.apiError}</span><Button variant="outline" className="min-h-11" onClick={() => jobs.refetch()}>{t.retry}</Button></AlertDescription>
      </Alert>
    ) : jobs.data?.length ? (
      <ul className={view === "card"
        ? "grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 lg:gap-2.5 2xl:grid-cols-6"
        : "divide-y divide-border border-y border-border"}>
        {jobs.data.map((job) => {
          const eligible = canDeleteJob(job)
          const checked = eligible && selection.has(job.id)
          const unavailable = !eligible ? copy.activeHint : !checked && selected.length >= JOB_BULK_MAX ? capHint : undefined
          return <JobItem key={job.id} job={job} view={view} selecting={selecting} checked={checked} unavailable={unavailable}
            deleting={deleting} stopPending={cancelJob.isPending} stopping={cancelJob.isPending && cancelJob.variables === job.id}
            onStop={() => cancelJob.mutate(job.id)}
            onDelete={(trigger) => {
              itemTrigger.current = trigger
              setConfirmation(job.id)
            }}
            onSelect={(nextChecked) => setSelection((current) => {
              const next = new Set(current)
              if (nextChecked && next.size < JOB_BULK_MAX) next.add(job.id)
              if (!nextChecked) next.delete(job.id)
              return next
            })}
          />
        })}
      </ul>
    ) : (
      <div className="border-y border-border py-12">
        <p className="font-medium wrap-anywhere">
          {activeWorkspace
            ? t.workspaces.emptyJobsInWorkspace.replace("{name}", activeWorkspace.name)
            : uncategorized ? t.workspaces.emptyJobsInUncategorized : t.emptyJobs}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">{effectiveWorkspaceId !== "all" ? t.workspaces.emptyJobsHint : t.startNow}</p>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button asChild size="sm" className="min-h-11"><Link to="/">{t.workspaces.createClipCta}</Link></Button>
          {effectiveWorkspaceId !== "all" && (
            <Button type="button" variant="outline" size="sm" onClick={() => setActiveWorkspaceId("all")} className="min-h-11">
              {t.workspaces.viewAllCta}
            </Button>
          )}
        </div>
      </div>
    )}

    {selecting && (
      <div className={cn(
        "pointer-events-none fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40 md:right-3",
        minimized ? "md:left-[80px]" : "md:left-[80px] xl:left-[228px]",
      )}>
        <div role="region" aria-label={copy.bulkActions} className="pointer-events-auto mx-auto flex max-w-md flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl border border-border bg-card p-2 shadow-xl shadow-black/15">
          <p role="status" className="min-w-0 flex-1 basis-28 pl-2 text-sm font-medium tabular-nums">{countLabel}</p>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
            <JobsIconButton label={copy.selectAll} disabled={deleting || !selectAll.length || selectAll.every((job) => selection.has(job.id))}
              onClick={() => setSelection(new Set(selectAll.map((job) => job.id)))}>
              <ListChecks aria-hidden="true" />
            </JobsIconButton>
            <JobsIconButton label={copy.clearSelection} disabled={deleting} onClick={exitSelection}><X aria-hidden="true" /></JobsIconButton>
            <JobsIconButton ref={deleteTrigger} label={copy.deleteSelected} disabled={!selected.length || deleting} className="text-destructive hover:text-destructive dark:hover:text-destructive"
              aria-haspopup="dialog" onClick={() => setConfirmation(selected.map((job) => job.id))}>
              <Trash2 aria-hidden="true" />
            </JobsIconButton>
          </div>
        </div>
      </div>
    )}

    <AlertDialog open={typeof confirmation === "string"} onOpenChange={(open) => { if (!open && !deleting) setConfirmation(null) }}>
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto motion-reduce:animate-none"
        data-vaul-no-drag={deleting ? "" : undefined}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const trigger = itemTrigger.current
          itemTrigger.current = null
          if (trigger?.isConnected && !trigger.disabled) trigger.focus()
          else focusFallbackControl()
        }}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t.deleteJob}?</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">
            {currentJob
              ? copy.deleteItemDescription.replace("{count}", String(currentJob.clipsCount)).replace("{title}", () => jobSource(currentJob, copy).title)
              : typeof confirmation === "string" && copy.deleteItemUnavailable}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting} className="min-h-11 focus-visible:ring-ring sm:min-h-11">{t.cancelAction}</AlertDialogCancel>
          <AlertDialogAction disabled={deleting}
            className="min-h-11 bg-destructive text-white hover:bg-[#962017] focus-visible:ring-ring sm:min-h-11 dark:bg-[#b42318] dark:hover:bg-[#962017]"
            onClick={(event) => {
              event.preventDefault()
              if (deleting) return
              if (!currentJob || !canDeleteJob(currentJob)) {
                setConfirmation(null)
                toast.error(copy.deleteItemUnavailable)
                return
              }
              deleteJobs.mutate(currentJob.id)
            }}>
            {deleting ? t.workspaces.bulkDeleting : t.deleteJob}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <Dialog open={Array.isArray(confirmation)} onOpenChange={(open) => { if (!open && !deleting) setConfirmation(null) }}>
      <DialogContent role="alertdialog" className="max-w-md"
        onInteractOutside={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const trigger = deleteTrigger.current
          if (trigger && !trigger.disabled) trigger.focus()
          else focusFallbackControl()
        }}>
        <DialogTitle>{(confirmed.length === 1 ? copy.deleteTitleOne : copy.deleteTitleMany).replace("{count}", String(confirmed.length))}</DialogTitle>
        <DialogDescription>
          {confirmed.length
            ? copy.deleteDescription.replace("{jobs}", String(confirmed.length)).replace("{clips}", String(confirmedClips))
            : copy.confirmationEmpty}
        </DialogDescription>
        <div className="flex flex-wrap justify-end gap-2">
          <DialogClose asChild><Button type="button" variant="outline" disabled={deleting} className="min-h-11">{t.cancelAction}</Button></DialogClose>
          <Button type="button" disabled={deleting || !confirmed.length}
            className="min-h-11 whitespace-normal bg-destructive text-white hover:bg-[#962017] dark:bg-[#b42318] dark:hover:bg-[#962017]"
            onClick={() => deleteJobs.mutate(confirmed.map((job) => job.id))}>
            {deleting ? t.workspaces.bulkDeleting : t.workspaces.bulkDelete}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  </section>
}

function JobsIconButton({ label, className, ...props }: ComponentProps<typeof Button> & { label: string }) {
  return <Tooltip>
    <TooltipTrigger asChild>
      <Button type="button" variant="ghost" size="icon" aria-label={label} {...props}
        className={cn("size-11 focus-visible:ring-ring aria-pressed:bg-primary aria-pressed:text-primary-foreground", className)} />
    </TooltipTrigger>
    <TooltipContent sideOffset={4}>{label}</TooltipContent>
  </Tooltip>
}

function JobActionsMenu({ job, title, deleting, onDelete }: {
  job: Job
  title: string
  deleting: boolean
  onDelete: (trigger: HTMLButtonElement) => void
}) {
  const t = useT()
  const trigger = useRef<HTMLButtonElement>(null)
  const openingDialog = useRef(false)
  const itemClass = "min-h-11 cursor-pointer focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <JobsIconButton ref={trigger} label={t.moreActions} aria-label={`${t.moreActions}, ${title}`} className="active:bg-muted">
        <MoreVertical aria-hidden="true" />
      </JobsIconButton>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-48 motion-reduce:animate-none"
      onCloseAutoFocus={(event) => {
        if (openingDialog.current) event.preventDefault()
        openingDialog.current = false
      }}>
      <DropdownMenuItem asChild className={itemClass}>
        {job.previewClip?.id
          ? <Link to="/clips/$clipId/edit" params={{ clipId: job.previewClip.id }}><Pencil aria-hidden="true" />{t.editClip}</Link>
          : <Link to="/" search={{ from: job.id }}><Pencil aria-hidden="true" />{t.jobList.editSettings}</Link>}
      </DropdownMenuItem>
      <DropdownMenuItem asChild className={itemClass}>
        <Link to="/" search={{ from: job.id }}><RefreshCw aria-hidden="true" />{t.regenerate}</Link>
      </DropdownMenuItem>
      {canDeleteJob(job) && <>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild variant="destructive" disabled={deleting} className={cn(itemClass, "w-full dark:data-[variant=destructive]:focus:text-red-300")}
          onSelect={() => {
            if (!trigger.current) return
            openingDialog.current = true
            onDelete(trigger.current)
          }}>
          <button type="button" disabled={deleting}><Trash2 aria-hidden="true" />{t.deleteJob}</button>
        </DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>
}

function JobItem({ job, view, selecting, checked, unavailable, deleting, stopping, stopPending, onSelect, onStop, onDelete }: {
  job: Job
  view: JobsView
  selecting: boolean
  checked: boolean
  unavailable?: string
  deleting: boolean
  stopping: boolean
  stopPending: boolean
  onSelect: (checked: boolean) => void
  onStop: () => void
  onDelete: (trigger: HTMLButtonElement) => void
}) {
  const t = useT()
  const locale = useLanguage().language
  const { workspacesById } = useWorkspaces()
  const hintId = useId()
  const card = view === "card"
  const active = job.status === "queued" || job.status === "running"
  const progress = Math.max(0, Math.min(100, job.progress))
  const { title, showUrl } = jobSource(job, t.jobList)
  const mode = job.mode === "auto" ? t.autoMode : job.mode === "manual" ? t.manualMode : null
  const clipSummary = (job.clipsCount === 1 ? t.jobList.clipOne : t.jobList.clipMany).replace("{count}", String(job.clipsCount))
  const sourceDetail = showUrl ? compactSourceDetail(job.url) : null
  const selectLabel = t.jobList.selectJob.replace(
    "{title}",
    () => [title, sourceDetail, clipSummary, relativeAge(job.createdAt, locale)].filter(Boolean).join(", "),
  )
  const stopLabel = stopping ? t.cancelling : job.clipsCount > 0
    ? t.finishJobWithCount.replace("{count}", String(job.clipsCount)) : t.cancelGenerate
  const StopIcon = stopping ? LoaderCircle : job.clipsCount > 0 ? CheckCircle2 : Square
  const checkbox = selecting && <>
    <Tooltip>
      <TooltipTrigger asChild>
        <label className={cn("relative grid size-11 shrink-0 place-items-center", unavailable || deleting ? "cursor-not-allowed" : "cursor-pointer")}>
          <input type="checkbox" className="peer absolute inset-0 size-full cursor-pointer disabled:cursor-not-allowed opacity-0"
            checked={checked} disabled={Boolean(unavailable) || deleting}
            aria-label={selectLabel} aria-describedby={unavailable ? hintId : undefined}
            onChange={(event) => onSelect(event.target.checked)} />
          <span aria-hidden="true" className="pointer-events-none grid size-5 place-items-center rounded border border-muted-foreground bg-card text-transparent peer-checked:border-primary peer-checked:bg-primary peer-checked:text-primary-foreground peer-disabled:opacity-50 peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background">
            <Check className="size-3.5" />
          </span>
        </label>
      </TooltipTrigger>
      <TooltipContent sideOffset={3} className="max-w-[min(20rem,90vw)] wrap-anywhere">{unavailable ?? selectLabel}</TooltipContent>
    </Tooltip>
    {unavailable && <span id={hintId} className="sr-only">{unavailable}</span>}
  </>
  const actions = <>
    <MoveJobWorkspaceMenu jobId={job.id} workspaceId={job.workspaceId} className="focus-visible:ring-ring sm:size-11" />
    {active && (
      <JobsIconButton label={stopLabel} data-testid={`jobs-list-cancel-${job.id}`} disabled={stopPending} onClick={onStop}
        className={cn(job.clipsCount === 0 && "text-destructive hover:text-destructive dark:hover:text-destructive")}>
        <StopIcon aria-hidden="true" className={cn(stopping && "motion-safe:animate-spin")} />
      </JobsIconButton>
    )}
    <JobActionsMenu job={job} title={title} deleting={deleting} onDelete={onDelete} />
  </>

  if (card) {
    const workspace = job.workspaceId ? workspacesById.get(job.workspaceId) : undefined
    const workspaceDot = workspace ? workspaceColorDotClass(workspace.color) : null
    const workspaceName = workspace ? workspace.name : t.workspaces.uncategorized
    const statusText = t.status[job.status]
    const statusOverlayClass = job.status === "done"
      ? "text-emerald-300"
      : active
        ? "text-sky-300"
        : job.status === "failed"
          ? "text-red-300"
          : "text-zinc-200"
    const ageLabel = relativeAge(job.createdAt, locale, "narrow")
    const activeStage = job.status === "running" && job.stage ? t.stages[job.stage] : statusText

    return <li className={cn(
      "group relative flex min-w-0 flex-col rounded-lg border border-border bg-card transition-colors hover:border-ring/60",
      checked && "border-amber-600 bg-secondary/40 ring-1 ring-amber-600 dark:border-amber-500 dark:ring-amber-500",
    )}>
      <Link to="/jobs/$jobId" params={{ jobId: job.id }} aria-describedby={selecting && unavailable ? hintId : undefined}
        className="flex min-w-0 flex-col rounded-t-[7px] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring">
        <span className="relative block aspect-video min-w-0 overflow-hidden rounded-t-[7px] bg-secondary">
          <JobPreview job={job} />
          <span className={cn(
            "pointer-events-none absolute top-1.5 left-1.5 z-10 inline-flex max-w-[calc(100%-0.75rem)] items-center rounded bg-zinc-950/85 px-1.5 py-0.5 text-[10px] font-semibold leading-tight backdrop-blur-xs",
            statusOverlayClass,
          )}>
            <span className="truncate">{statusText}</span>
          </span>
          <span className="pointer-events-none absolute right-1.5 bottom-1.5 z-10 inline-flex items-center rounded bg-zinc-950/85 px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-tight tabular-nums text-zinc-50 backdrop-blur-xs">
            <span aria-hidden="true">{active ? `${progress}%` : job.clipsCount}</span>
            <span className="sr-only">{active ? `${activeStage}, ${progress}%` : clipSummary}</span>
          </span>
        </span>
        <span className="block truncate px-2 pt-1 text-xs font-semibold leading-tight text-foreground">{title}</span>
      </Link>

      <div className={cn("mt-1 flex min-w-0 items-center gap-1 pr-2", !selecting && "pl-2")}>
        {checkbox}
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-[11px] leading-tight text-muted-foreground">
          {workspaceDot && <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", workspaceDot)} />}
          <span className="min-w-0 truncate">{workspaceName}</span>
          {ageLabel && <>
            <span aria-hidden="true" className="shrink-0">·</span>
            <time dateTime={job.createdAt} className="shrink-0 whitespace-nowrap">{ageLabel}</time>
          </>}
        </div>
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-end gap-1 px-0.5 pb-1">{actions}</div>

      {active && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-1 overflow-hidden rounded-b-[7px] bg-muted-foreground/20">
          <div className="h-full bg-sky-600 dark:bg-sky-400 motion-safe:transition-[width]" style={{ width: `${progress}%` }} />
        </div>
      )}
    </li>
  }

  return <li className={cn(
    "grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-1 p-1 sm:gap-x-2 sm:px-2",
    checked && "bg-secondary ring-1 ring-inset ring-ring",
  )}>
    {selecting && <div className="col-start-1 row-start-2 sm:row-start-1">{checkbox}</div>}
    <Link to="/jobs/$jobId" params={{ jobId: job.id }} aria-describedby={selecting && unavailable ? hintId : undefined}
      className={cn(
        "group col-span-full row-start-1 grid min-w-0 gap-2 rounded-lg px-2 py-3 outline-none hover:bg-secondary/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:items-center sm:gap-4 sm:py-4",
        selecting ? "sm:col-span-1 sm:col-start-2" : "sm:col-span-2",
        "sm:grid-cols-[minmax(0,1fr)_minmax(7rem,auto)] xl:grid-cols-[minmax(0,1fr)_minmax(13rem,auto)]",
      )}>
      <span className="grid min-w-0 gap-1">
        <span className="truncate text-sm font-semibold">{title}</span>
        {showUrl && <span className="truncate text-xs text-muted-foreground">{job.url}</span>}
        <WorkspaceBadge workspaceId={job.workspaceId} showUncategorized className="mt-1 min-w-0 justify-self-start" />
      </span>
      <span className="grid min-w-0 gap-1.5">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className={cn("min-w-0 rounded border px-1.5 py-0.5 font-medium wrap-anywhere",
            job.status === "failed" ? "border-destructive/45 text-destructive" : active ? "border-accent/50 text-accent" : "border-border text-muted-foreground")}>
            {job.status === "running" && job.stage ? t.stages[job.stage] : t.status[job.status]}
          </span>
          <span className="text-muted-foreground">{clipSummary}</span>
          {active && <span className="flex w-24 items-center gap-1.5 text-muted-foreground">
            <span aria-hidden="true" className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted-foreground/25">
              <span className="block h-full bg-accent motion-safe:transition-[width]" style={{ width: `${progress}%` }} />
            </span>
            <span className="tabular-nums">{progress}%</span>
          </span>}
        </span>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {mode && <span>{mode}</span>}
          <span className="tabular-nums">{job.aspectRatio}</span>
          <time dateTime={job.createdAt}>{relativeAge(job.createdAt, locale)}</time>
          <ArrowUpRight aria-hidden="true" className="ml-auto size-4 shrink-0 group-hover:text-foreground" />
        </span>
      </span>
    </Link>
    <div className="col-start-3 row-start-2 flex items-center gap-1 sm:row-start-1">{actions}</div>
  </li>
}

function compactSourceDetail(url: string): string | null {
  try {
    const parsed = new URL(url)
    const detail = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}`.trim()
    if (!detail) return null
    return detail.length > 48 ? `${detail.slice(0, 45)}...` : detail
  } catch {
    return url.length > 48 ? `${url.slice(0, 45)}...` : url
  }
}

function JobPreview({ job }: { job: Job }) {
  const frame = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  const preview = job.previewClip
  const { url: poster } = useClipPoster(visible ? preview?.id : undefined, preview?.editorRevision)
  const thumbnail = !job.primarySource || job.primarySource.kind === "url"
    ? getYouTubeThumbnail(job.primarySource?.url || job.url) : null
  const src = preview ? poster : thumbnail
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const Icon = thumbnail ? CirclePlay : job.primarySource?.kind === "upload" || job.url === "Desktop upload" ? Upload
    : job.primarySource?.kind === "clip" || job.url === "Merged clips" ? Film : Link2

  useEffect(() => {
    if (!preview?.id || visible || !frame.current) return
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      setVisible(true)
      observer.disconnect()
    })
    observer.observe(frame.current)
    return () => observer.disconnect()
  }, [preview?.id, visible])

  return <span ref={frame} aria-hidden="true" className="relative grid size-full min-w-0 place-items-center overflow-hidden bg-secondary text-muted-foreground">
    <Icon className="size-6" />
    {src && src !== failedSrc && <img src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
      onError={() => setFailedSrc(src)} className={cn("absolute inset-0 size-full bg-secondary object-contain", !preview && "object-cover")} />}
  </span>
}
