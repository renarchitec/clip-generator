import { createFileRoute, Link, redirect } from "@tanstack/react-router"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowUpRight, CheckCircle2, LoaderCircle, Square } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { WorkspaceShell } from "@/components/chrome"
import { MoveJobWorkspaceMenu, WorkspaceBadge } from "@/components/workspace-switcher"
import { api, type Job, type JobSnapshot, type User } from "@/lib/api"
import { getCurrentUser } from "@/lib/auth"
import { relativeAge, sourceLabel } from "@/lib/format"
import { useLanguage, useT } from "@/lib/i18n"
import { useWorkspaces, WORKSPACE_UNCATEGORIZED } from "@/lib/workspaces"

export const Route = createFileRoute("/jobs/")({
  beforeLoad: async ({ location }) => {
    const user = await getCurrentUser()
    if (!user) throw redirect({ to: "/login", search: { redirect: location.href } })
    return { user }
  },
  component: JobsIndex,
})

function JobsIndex() {
  const { user } = Route.useRouteContext() as { user: User }
  const t = useT()
  const locale = useLanguage().language === "id" ? "id" : "en"
  const client = useQueryClient()
  const { hydrated, effectiveWorkspaceId, activeWorkspace, setActiveWorkspaceId, workspaces } = useWorkspaces()
  const jobs = useQuery({
    queryKey: ["jobs", "list", effectiveWorkspaceId],
    queryFn: () => {
      const qs = effectiveWorkspaceId !== "all" ? `?workspaceId=${encodeURIComponent(effectiveWorkspaceId)}` : ""
      return api<Job[]>(`/jobs${qs}`)
    },
    enabled: hydrated,
    refetchInterval: 5000,
  })
  const cancelJob = useMutation({
    mutationFn: (id: string) => api<JobSnapshot>(`/jobs/${id}/cancel`, { method: "POST" }),
    onSuccess: (updated) => {
      client.setQueryData(["jobs", updated.id], updated)
      void client.invalidateQueries({ queryKey: ["jobs", updated.id] })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["clips", "recent"] })
      const savedCount = updated.clips.filter((clip) => !clip.deletedAt).length
      if (updated.status === "done") {
        toast.success(t.jobFinishedEarly.replace("{count}", String(savedCount)))
      } else {
        toast.success(t.jobCancelled)
      }
    },
    onError: () => toast.error(t.jobStopFailed),
  })
  const cancellingJobId = cancelJob.isPending ? cancelJob.variables : null
  const activeFilterName =
    effectiveWorkspaceId === WORKSPACE_UNCATEGORIZED
      ? t.workspaces.uncategorized
      : activeWorkspace?.name ?? null

  return <WorkspaceShell user={user}>
    <div className="mb-4 flex flex-wrap items-end justify-between gap-4 border-b border-border pb-4 sm:mb-6 sm:pb-5">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="font-display text-xl font-medium tracking-[-.025em]">{t.jobs}</h2>
          {activeFilterName && (
            <WorkspaceBadge
              workspaceId={activeWorkspace?.id ?? null}
              showUncategorized={effectiveWorkspaceId === WORKSPACE_UNCATEGORIZED}
            />
          )}
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{t.jobsDescription}</p>
      </div>
      {jobs.data && <span className="font-mono text-xs tabular-nums text-muted-foreground">{jobs.data.length}</span>}
    </div>
    {jobs.isPending ? <div className="divide-y divide-border border-y border-border" role="status" aria-label={t.loading}>{[0, 1, 2, 3].map((item) => <div key={item} className="space-y-3 py-5"><Skeleton className="h-4 w-1/3"/><Skeleton className="h-2 w-full"/></div>)}</div> : jobs.isError ? <Alert variant="destructive"><AlertDescription className="flex flex-wrap items-center justify-between gap-3"><span>{t.apiError}</span><Button variant="outline" onClick={() => jobs.refetch()}>{t.retry}</Button></AlertDescription></Alert> : jobs.data?.length ? <div className="divide-y divide-border border-y border-border">{jobs.data.map((job) => {
      const active = job.status === "queued" || job.status === "running"
      const stopping = cancellingJobId === job.id
      const progress = Math.max(0, Math.min(100, job.progress))
      return <div key={job.id} className="group flex flex-col transition-colors hover:bg-secondary/30 sm:flex-row sm:items-center sm:gap-2 sm:px-3">
        <Link to="/jobs/$jobId" params={{ jobId: job.id }} className="flex min-h-20 min-w-0 flex-1 flex-col gap-y-2 py-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:grid sm:grid-cols-[minmax(0,1fr)_auto_auto_auto] sm:items-center sm:gap-x-6">
          <span className="flex items-center gap-3 sm:contents">
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-medium">{sourceLabel(job.url)}</span>
                {(job.workspaceId || workspaces.length > 0) && (
                  <WorkspaceBadge
                    workspaceId={job.workspaceId}
                    showUncategorized={effectiveWorkspaceId === "all" && workspaces.length > 0}
                  />
                )}
              </span>
              <span className="mt-1 block truncate text-xs text-muted-foreground">{job.url}</span>
            </span>
            <span className={`shrink-0 rounded-sm border px-2 py-1 text-xs ${job.status === "failed" ? "border-destructive/40 text-destructive" : job.status === "done" || job.status === "cancelled" ? "border-border text-muted-foreground" : "border-accent/40 text-accent"}`}>{job.status === "running" && job.stage ? t.stages[job.stage] : t.status[job.status]}</span>
          </span>
          <span className="flex items-center gap-3 sm:contents">
            <span className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground sm:gap-3">
              <span>{job.clipsCount} {t.clipCountLabel}</span>
              {active && <span className="flex min-w-0 flex-1 items-center gap-1.5 sm:w-28 sm:flex-none sm:gap-2"><span className="h-1 min-w-2 flex-1 overflow-hidden rounded-full bg-secondary"><span className="block h-full bg-accent transition-[width] duration-500" style={{ width: `${progress}%` }} /></span><span className="font-mono tabular-nums">{progress}%</span></span>}
            </span>
            <span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted-foreground sm:gap-2">{relativeAge(job.createdAt, locale)}<ArrowUpRight className="size-4 shrink-0 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" aria-hidden="true"/></span>
          </span>
        </Link>
        <div className="flex shrink-0 items-center justify-end gap-1.5 pb-4 sm:pb-0">
          <MoveJobWorkspaceMenu jobId={job.id} workspaceId={job.workspaceId} variant="icon" />
          {active && (
            <Button
              type="button"
              size="sm"
              variant={job.clipsCount > 0 ? "secondary" : "outline"}
              data-testid={`jobs-list-cancel-${job.id}`}
              disabled={cancelJob.isPending}
              onClick={() => cancelJob.mutate(job.id)}
              className={job.clipsCount > 0 ? "h-8 gap-1.5 text-xs" : "h-8 gap-1.5 border-destructive/35 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"}
            >
              {stopping ? (
                <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
              ) : job.clipsCount > 0 ? (
                <CheckCircle2 aria-hidden="true" className="size-3.5" />
              ) : (
                <Square aria-hidden="true" className="size-3.5" />
              )}
              {stopping
                ? t.cancelling
                : job.clipsCount > 0
                  ? t.finishJobWithCount.replace("{count}", String(job.clipsCount))
                  : t.cancelGenerate}
            </Button>
          )}
        </div>
      </div>
    })}</div> : <div className="border-y border-border py-12">
      <p className="font-medium">
        {activeWorkspace
          ? t.workspaces.emptyJobsInWorkspace.replace("{name}", activeWorkspace.name)
          : effectiveWorkspaceId === WORKSPACE_UNCATEGORIZED
            ? t.workspaces.emptyJobsInUncategorized
            : t.emptyJobs}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        {effectiveWorkspaceId !== "all" ? t.workspaces.emptyJobsHint : t.startNow}
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button asChild size="sm" className="min-h-10 sm:min-h-9">
          <Link to="/">{t.workspaces.createClipCta}</Link>
        </Button>
        {effectiveWorkspaceId !== "all" && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setActiveWorkspaceId("all")}
            className="min-h-10 sm:min-h-9"
          >
            {t.workspaces.viewAllCta}
          </Button>
        )}
      </div>
    </div>}
  </WorkspaceShell>
}
