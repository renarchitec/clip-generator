import { useRuntime } from "@/lib/use-runtime"
import { createFileRoute, Link, redirect } from "@tanstack/react-router"
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { RefreshCw, Search } from "lucide-react"
import { useContext, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination"
import { Skeleton } from "@/components/ui/skeleton"
import { WorkspaceShell } from "@/components/chrome"
import { WorkspaceBadge } from "@/components/workspace-switcher"
import { useWorkspaces, WORKSPACE_UNCATEGORIZED } from "@/lib/workspaces"
import { invalidatePublicationSummaries } from "@/hooks/use-desktop-clip-publications"
import { api, linkedRemoteClipId, refreshBulkPublicationMetrics, type PaginatedClipsResponse, type User } from "@/lib/api"
import { getCurrentUser } from "@/lib/auth"
import {
  CLIPS_PAGE_SIZE,
  clipsPageRange,
  parseClipsPageParam,
  resolvePageJump,
} from "@/lib/clips-pagination"
import { relativeAge, sourceLabel } from "@/lib/format"
import { useLanguage, useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import { ClipCard, ClipCardGrid, ClipFeedContext, ClipFeedProvider } from "@/components/clip-card"

type ClipsSearch = { page?: number }

export const Route = createFileRoute("/clips")({
  validateSearch: (search: Record<string, unknown>): ClipsSearch => {
    const page = parseClipsPageParam(search.page)
    return page ? { page } : {}
  },
  beforeLoad: async ({ location }) => {
    const user = await getCurrentUser()
    if (!user) throw redirect({ to: "/login", search: { redirect: location.href } })
    return { user }
  },
  component: ClipsPage,
})

function ClipsPage() {
  const { user } = Route.useRouteContext() as { user: User }
  const { page: searchPage } = Route.useSearch()
  const navigate = Route.useNavigate()
  const page = searchPage ?? 1
  const t = useT()
  const locale = useLanguage().language === "id" ? "id" : "en"
  const [search, setSearch] = useState("")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  const [pageInput, setPageInput] = useState(String(page))
  const searchRef = useRef<HTMLInputElement>(null)
  const { hydrated, effectiveWorkspaceId, activeWorkspace, setActiveWorkspaceId } = useWorkspaces()
  const prevWorkspaceIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!hydrated) return
    if (prevWorkspaceIdRef.current === null) {
      prevWorkspaceIdRef.current = effectiveWorkspaceId
      return
    }
    if (prevWorkspaceIdRef.current === effectiveWorkspaceId) return
    prevWorkspaceIdRef.current = effectiveWorkspaceId
    if (page !== 1) {
      void navigate({ search: {}, replace: true })
    }
  }, [hydrated, effectiveWorkspaceId, page, navigate])

  useEffect(() => {
    const trimmed = search.trim()
    const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 250)
    return () => window.clearTimeout(timer)
  }, [search])

  const clips = useQuery({
    queryKey: ["clips", "recent", "list", { page, limit: CLIPS_PAGE_SIZE, search: debouncedSearch, workspaceId: effectiveWorkspaceId }],
    queryFn: () => {
      const qs = new URLSearchParams({ page: String(page), limit: String(CLIPS_PAGE_SIZE) })
      if (debouncedSearch) qs.set("search", debouncedSearch)
      if (effectiveWorkspaceId !== "all") qs.set("workspaceId", effectiveWorkspaceId)
      return api<PaginatedClipsResponse>(`/clips?${qs.toString()}`)
    },
    enabled: hydrated,
    placeholderData: keepPreviousData,
  })

  const items = clips.data?.items ?? []
  const feedItems = items.map((clip, index) => ({
    clip,
    index,
    meta: `${sourceLabel(clip.job.url)} · ${relativeAge(clip.createdAt, locale)}`,
  }))
  const total = clips.data?.total ?? 0
  const totalPages = clips.data?.totalPages ?? 1
  const currentPage = clips.data?.page ?? page

  useEffect(() => {
    setPageInput(String(currentPage))
  }, [currentPage])

  useEffect(() => {
    if (!clips.data || clips.isPlaceholderData) return
    if (clips.data.page !== page) {
      void navigate({ search: clips.data.page > 1 ? { page: clips.data.page } : {}, replace: true })
    }
  }, [clips.data, clips.isPlaceholderData, page, navigate])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        searchRef.current?.focus()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const goToPage = (target: number) => {
    const clamped = Math.min(Math.max(1, totalPages), Math.max(1, Math.trunc(target)))
    setPageInput(String(clamped))
    if (clamped === page) return
    void navigate({ search: clamped > 1 ? { page: clamped } : {} })
    window.scrollTo({ top: 0, behavior: "smooth" })
  }

  const commitPageJump = () => {
    const target = resolvePageJump(pageInput, totalPages)
    if (target === null) {
      setPageInput(String(currentPage))
      return
    }
    goToPage(target)
  }

  const handleSearchChange = (value: string) => {
    setSearch(value)
    if (page !== 1) {
      void navigate({ search: {}, replace: true })
    }
  }

  const { from, to } = clipsPageRange(currentPage, clips.data?.limit ?? CLIPS_PAGE_SIZE, total)
  const isFirstPage = currentPage <= 1
  const isLastPage = currentPage >= totalPages
  const prevPage = Math.max(1, currentPage - 1)
  const nextPage = Math.min(totalPages, currentPage + 1)

  return <ClipFeedProvider items={feedItems}><WorkspaceShell user={user}>
    <div className="mb-5 flex flex-wrap items-end justify-between gap-4 border-b border-border pb-4 sm:mb-7 sm:gap-5 sm:pb-6">
      <div>
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="font-display text-3xl font-medium tracking-[-.045em]">{t.clips}</h2>
          {(activeWorkspace || effectiveWorkspaceId === WORKSPACE_UNCATEGORIZED) && (
            <WorkspaceBadge
              workspaceId={activeWorkspace?.id ?? null}
              showUncategorized={effectiveWorkspaceId === WORKSPACE_UNCATEGORIZED}
            />
          )}
        </div>
        <p className="mt-2 text-sm text-muted-foreground">
          {t.latestFirst}
          {total > 0 ? ` · ${total} ${t.clipCountLabel}` : ""}
        </p>
      </div>
      <div className="flex w-full min-w-0 flex-wrap items-center gap-2.5 sm:w-auto">
        <RefreshClipStats />
        <div className="relative w-full sm:w-72">
          <Search aria-hidden className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"/>
          <label className="sr-only" htmlFor="clip-search">{t.searchClips}</label>
          <Input
            ref={searchRef}
            id="clip-search"
            type="search"
            placeholder={t.searchClips}
            value={search}
            onChange={(event) => handleSearchChange(event.target.value)}
            className="h-11 bg-card pl-9 pr-3 sm:pr-16 [@media(hover:none)]:pr-3"
          />
          <kbd className="pointer-events-none absolute right-3 top-1/2 hidden -translate-y-1/2 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline-flex [@media(hover:none)]:hidden">
            {t.searchShortcut}
          </kbd>
        </div>
      </div>
    </div>
    {clips.isPending ? (
      <div role="status" aria-label={t.loading} className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-8">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((item) => (
          <div key={item}>
            <Skeleton className="aspect-[9/16] w-full rounded-lg"/>
            <Skeleton className="mt-3 h-4 w-4/5"/>
            <Skeleton className="mt-2 h-3 w-2/3"/>
          </div>
        ))}
      </div>
    ) : clips.isError ? (
      <Alert variant="destructive">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
          <span>{t.apiError}</span>
          <Button variant="outline" onClick={() => clips.refetch()}>{t.retry}</Button>
        </AlertDescription>
      </Alert>
    ) : items.length ? (
      <>
        <div className={cn(clips.isPlaceholderData && "opacity-60 transition-opacity")}>
          <ClipCardGrid aspectRatio="9:16">
            {feedItems.map((item) => (
              <ClipCard key={item.clip.id} frame="uniform" {...item} />
            ))}
          </ClipCardGrid>
        </div>

        {totalPages > 1 && (
          <div className="mt-6 flex flex-col items-center justify-between gap-3 border-t border-border pt-5 sm:mt-8 sm:flex-row sm:pt-6">
            <p className="text-xs tabular-nums text-muted-foreground">
              {t.paginationShowing
                .replace("{from}", String(from))
                .replace("{to}", String(to))
                .replace("{total}", String(total))}
            </p>
            <Pagination className="mx-0 w-auto">
              <PaginationContent className="gap-1.5">
                <PaginationItem>
                  <PaginationPrevious
                    href={prevPage > 1 ? `/clips?page=${prevPage}` : "/clips"}
                    text={t.paginationPrevious}
                    aria-label={t.previousClips}
                    aria-disabled={isFirstPage}
                    tabIndex={isFirstPage ? -1 : undefined}
                    className={cn(
                      "h-9 border border-border bg-card px-2.5",
                      isFirstPage && "pointer-events-none opacity-50",
                    )}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                        if (isFirstPage) event.preventDefault()
                        return
                      }
                      event.preventDefault()
                      if (!isFirstPage) goToPage(currentPage - 1)
                    }}
                  />
                </PaginationItem>

                <PaginationItem>
                  <form
                    onSubmit={(event) => {
                      event.preventDefault()
                      commitPageJump()
                    }}
                    className="flex items-center gap-1.5 px-1"
                  >
                    <label htmlFor="clips-page-input" className="text-xs text-muted-foreground">
                      {t.paginationPage}
                    </label>
                    <Input
                      id="clips-page-input"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      aria-label={t.paginationGoToPage}
                      value={pageInput}
                      onChange={(event) => setPageInput(event.target.value.replace(/\D+/g, ""))}
                      onBlur={commitPageJump}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          setPageInput(String(currentPage))
                          event.currentTarget.blur()
                        }
                      }}
                      className="h-9 w-14 bg-card px-2 text-center font-mono text-xs tabular-nums"
                    />
                    <span className="text-xs tabular-nums text-muted-foreground">/ {totalPages}</span>
                  </form>
                </PaginationItem>

                <PaginationItem>
                  <PaginationNext
                    href={`/clips?page=${nextPage}`}
                    text={t.paginationNext}
                    aria-label={t.nextClips}
                    aria-disabled={isLastPage}
                    tabIndex={isLastPage ? -1 : undefined}
                    className={cn(
                      "h-9 border border-border bg-card px-2.5",
                      isLastPage && "pointer-events-none opacity-50",
                    )}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                        if (isLastPage) event.preventDefault()
                        return
                      }
                      event.preventDefault()
                      if (!isLastPage) goToPage(currentPage + 1)
                    }}
                  />
                </PaginationItem>
              </PaginationContent>
            </Pagination>
          </div>
        )}
      </>
    ) : (
      <div className="grid min-h-64 place-items-center rounded-xl border border-dashed border-border bg-card/40 px-5 py-8 text-center">
        <div>
          <p className="font-medium">
            {debouncedSearch
              ? t.noSearchResults
              : activeWorkspace
                ? t.workspaces.emptyClipsInWorkspace.replace("{name}", activeWorkspace.name)
                : effectiveWorkspaceId === WORKSPACE_UNCATEGORIZED
                  ? t.workspaces.emptyClipsInUncategorized
                  : t.empty}
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            {debouncedSearch
              ? t.noSearchResults
              : effectiveWorkspaceId !== "all"
                ? t.workspaces.emptyClipsHint
                : t.startNow}
          </p>
          {!debouncedSearch && (
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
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
          )}
        </div>
      </div>
    )}
  </WorkspaceShell></ClipFeedProvider>
}

function RefreshClipStats() {
  const t = useT()
  const { isDesktop, publishEnabled } = useRuntime()
  const feed = useContext(ClipFeedContext)
  const client = useQueryClient()
  const publishedClipIds = new Set<string>()
  for (const { clip } of feed?.items ?? []) {
    const id = isDesktop ? linkedRemoteClipId(clip) : clip.id
    if (id && feed?.publicationsFor(clip)?.some((pub) => pub.status === "published")) publishedClipIds.add(id)
  }

  const refreshStats = useMutation({
    mutationFn: (clipIds: string[]) => refreshBulkPublicationMetrics(clipIds),
    onSuccess: (result) => {
      void client.invalidateQueries({ queryKey: ["clips", "recent"] })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void invalidatePublicationSummaries(client)
      if (result.refreshed > 0) {
        toast.success(
          result.refreshed === 1
            ? t.statsRefreshedOne
            : t.statsRefreshed.replace("{count}", String(result.refreshed)),
        )
      } else {
        toast.info(t.statsUpToDate)
      }
    },
    onError: () => toast.error(t.statsRefreshFailed),
  })

  if (!publishEnabled || !publishedClipIds.size) return null
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="w-full min-h-10 gap-1.5 px-3 sm:w-auto sm:min-h-9"
      disabled={refreshStats.isPending}
      onClick={() => refreshStats.mutate([...publishedClipIds])}
    >
      <RefreshCw aria-hidden="true" className={cn("size-3.5", refreshStats.isPending && "motion-safe:animate-spin")}/>
      {refreshStats.isPending ? t.refreshingStats : t.refreshStats}
    </Button>
  )
}
